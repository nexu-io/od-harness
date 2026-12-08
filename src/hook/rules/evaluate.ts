// Top-level stateless policy evaluators for shell commands and edit tools (Plan 2.1.1 - 2.1.6).
import {
  classifyProtectedPath,
  detectsManagedBlockTouch,
  isCaseInsensitivePlatform,
  protectedPathNextStep,
  resolveRepoRelative,
} from "../paths.ts";
import { analyzeShellCommand } from "../shell/expand.ts";
import type { AnalyzedEnvAssignment } from "../shell/types.ts";
import type { EditTarget, HookEvalContext, PreToolDecision, RuleVerdict } from "../types.ts";
import { GIT_REDIRECT_ENV_VARS, isGitConfigEnvVar } from "./data.ts";
import { evaluateGhCommand } from "./gh.ts";
import { evaluateGitCommand } from "./git.ts";
import { evaluateOpaqueKeywordFallback, evaluatePowerShellIdioms } from "./opaque.ts";
import {
  evaluateOxlintOrHarnessCommand,
  evaluateRmAndBulkWriteCommands,
  evaluateWriteTargets,
} from "./pkg-and-fs.ts";
import { evaluatePackageManagerCommand } from "./pkg.ts";
import { makeVerdict } from "./verdict.ts";

const DECISION_RANK: Readonly<Record<PreToolDecision, number>> = {
  allow: 0,
  "allow-with-notice": 1,
  ask: 2,
  deny: 3,
};

function evaluateEnvAssignments(
  assignments: readonly AnalyzedEnvAssignment[],
  ctx: HookEvalContext,
  verdicts: RuleVerdict[],
): void {
  for (const a of assignments) {
    if (isGitConfigEnvVar(a.name)) {
      verdicts.push(
        makeVerdict(
          "git-config-env",
          ctx,
          `Setting git configuration environment variable '${a.name}' is denied.`,
        ),
      );
    } else if (GIT_REDIRECT_ENV_VARS.has(a.name)) {
      verdicts.push(
        makeVerdict(
          "git-redirect-env",
          ctx,
          `Setting '${a.name}' redirects git to another repository or index.`,
        ),
      );
    }
  }
}

export function selectHighestVerdict(
  verdicts: readonly RuleVerdict[],
  logNotice?: string,
): RuleVerdict {
  let best: RuleVerdict | null = null;
  for (const v of verdicts) {
    if (best === null || DECISION_RANK[v.decision] > DECISION_RANK[best.decision]) {
      best = v;
    }
  }
  if (best !== null) return best;
  return {
    ruleId: "allow",
    row: "-",
    decision: "allow",
    reason: "",
    ...(logNotice ? { logNotice } : {}),
  };
}

export interface ShellEvaluationResult {
  readonly verdict: RuleVerdict;
  readonly allVerdicts: readonly RuleVerdict[];
  readonly opaque: boolean;
}

export function evaluateShellCommand(command: string, ctx: HookEvalContext): ShellEvaluationResult {
  const analysis = analyzeShellCommand(command, ctx.cwd, ctx.repoRoot);
  const verdicts: RuleVerdict[] = [];

  evaluateEnvAssignments(analysis.envAssignments, ctx, verdicts);

  for (const pipe of analysis.pipesToInterpreter) {
    verdicts.push(
      makeVerdict(
        "pipe-to-interpreter",
        ctx,
        `Piping dynamic output directly into '${pipe.interpreter}' is denied.`,
      ),
    );
  }

  for (const cmd of analysis.commands) {
    const lowerName = cmd.name.toLowerCase();
    if (
      lowerName === "remove-item" ||
      lowerName === "set-content" ||
      lowerName === "out-file" ||
      lowerName === "add-content"
    ) {
      evaluatePowerShellIdioms(cmd.rawCommand, ctx, verdicts);
      continue;
    }

    if (cmd.name === "git") {
      for (const v of evaluateGitCommand(cmd, ctx)) verdicts.push(v);
    } else if (cmd.name === "gh") {
      for (const v of evaluateGhCommand(cmd, ctx)) verdicts.push(v);
    } else if (
      cmd.name === "npm" ||
      cmd.name === "pnpm" ||
      cmd.name === "yarn" ||
      cmd.name === "bun"
    ) {
      evaluatePackageManagerCommand(cmd, ctx, verdicts);
    } else if (cmd.name === "oxlint" || cmd.name === "od-harness") {
      evaluateOxlintOrHarnessCommand(cmd, ctx, verdicts);
    } else if (
      cmd.name === "rm" ||
      cmd.name === "mv" ||
      cmd.name === "patch" ||
      cmd.name === "unzip" ||
      cmd.name === "tar"
    ) {
      evaluateRmAndBulkWriteCommands(cmd, ctx, verdicts);
    }
  }

  evaluateWriteTargets(analysis.writeTargets, ctx, verdicts);
  if (ctx.resolvePath) {
    const aliases = analysis.writeTargets.flatMap((write) => {
      if (write.kind === "inline-code" || write.target === null || write.cwdUnknown) return [];
      const target = ctx.resolvePath?.(write.target, write.cwd);
      return target && target !== write.target ? [{ ...write, target }] : [];
    });
    evaluateWriteTargets(aliases, ctx, verdicts);
  }

  let logNotice: string | undefined;
  for (const seg of analysis.opaqueSegments) {
    if (seg.deny === true) {
      verdicts.push(
        makeVerdict("opaque-deny", ctx, `Unanalyzable shell command (${seg.reason}) is denied.`, {
          opaqueFallback: true,
        }),
      );
      continue;
    }
    const notice = evaluateOpaqueKeywordFallback(seg.raw, seg.reason, ctx, verdicts);
    if (notice && !logNotice) logNotice = notice;
  }

  return {
    verdict: selectHighestVerdict(verdicts, logNotice),
    allVerdicts: verdicts,
    opaque: analysis.opaqueSegments.length > 0,
  };
}

/** Extract target files and per-file patch snippets from Codex `apply_patch` input. */
/** A unified diff header path without its `a/` or `b/` prefix and timestamp; null for /dev/null. */
function unifiedPath(text: string): string | null {
  const file = text.replace(/\t.*$/, "").trim();
  if (file === "/dev/null") return null;
  return file.replace(/^[ab]\//, "");
}

interface UnifiedSection {
  paths: string[];
  whole: boolean;
  hunks: boolean;
  lines: string[];
}

/**
 * Targets of a Codex `apply_patch` call, in patch order. Adding, deleting or moving a file replaces
 * all of its content (`fullOverwrite`), as a whole-file write does on the other agents. Unified
 * diffs are read file by file: creation, deletion and renames mark only their own file, and hunk
 * lines counted by their `@@` header are never read as file headers.
 */
export function extractApplyPatchTargets(patchText: string): EditTarget[] {
  const targets: EditTarget[] = [];
  const lines = patchText.replaceAll("\r\n", "\n").split("\n");
  let currentPath: string | null = null;
  let currentWhole = false;
  let currentMove: string | null = null;
  let currentSnippet: string[] = [];
  const unified: { section: UnifiedSection | null; old: number; new: number } = {
    section: null,
    old: 0,
    new: 0,
  };

  const flush = (): void => {
    if (currentPath !== null) {
      targets.push({
        path: currentPath,
        contentHint: currentSnippet.join("\n"),
        ...(currentWhole ? { fullOverwrite: true } : {}),
      });
      if (currentMove !== null) targets.push({ path: currentMove, fullOverwrite: true });
    }
    currentPath = null;
    currentWhole = false;
    currentMove = null;
    currentSnippet = [];
  };
  const close = (): void => {
    const { section } = unified;
    if (section) {
      for (const file of new Set(section.paths)) {
        targets.push({
          path: file,
          contentHint: section.lines.join("\n"),
          ...(section.whole ? { fullOverwrite: true } : {}),
        });
      }
    }
    unified.section = null;
  };
  const open = (): UnifiedSection => {
    close();
    const section = { paths: [], whole: false, hunks: false, lines: [] };
    unified.section = section;
    return section;
  };

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    const section = unified.section;
    if (section && (unified.old > 0 || unified.new > 0)) {
      // Inside a counted hunk: every line is content.
      section.lines.push(line);
      if (line.startsWith("-")) unified.old--;
      else if (line.startsWith("+")) unified.new--;
      else if (!line.startsWith("\\")) {
        unified.old--;
        unified.new--;
      }
      continue;
    }
    const match = /^\*\*\*\s+(Update|Add|Delete)\s+File:\s+(.+)$/.exec(line);
    if (match?.[2]) {
      flush();
      close();
      currentPath = match[2].trim();
      // Adding over an existing file or deleting one replaces all of its content.
      currentWhole = match[1] !== "Update";
      continue;
    }
    const moveMatch = /^\*\*\*\s+Move\s+to:\s+(.+)$/.exec(line);
    if (moveMatch?.[1] && currentPath !== null) {
      // The source loses its content and the destination receives all of it.
      currentWhole = true;
      currentMove = moveMatch[1].trim();
      continue;
    }
    if (currentPath !== null) {
      currentSnippet.push(line);
      continue;
    }
    const git = /^diff --git (?:a\/)?(.+?) (?:b\/)?(.+)$/.exec(line);
    if (git?.[1] && git[2]) {
      const opened = open();
      opened.paths.push(git[1], git[2]);
      if (git[1] !== git[2]) opened.whole = true;
      continue;
    }
    const next = lines[index + 1];
    if (line.startsWith("--- ") && next?.startsWith("+++ ")) {
      const opened = section && !section.hunks ? section : open();
      const before = unifiedPath(line.slice(4));
      const after = unifiedPath(next.slice(4));
      for (const file of [before, after]) if (file) opened.paths.push(file);
      if (before === null || after === null || before !== after) opened.whole = true;
      index++;
      continue;
    }
    if (!section) continue;
    const extended = /^(?:rename|copy) (?:from|to) (.+)$/.exec(line);
    if (extended?.[1]) {
      section.paths.push(extended[1]);
      section.whole = true;
      continue;
    }
    if (/^(?:new|deleted) file mode /.test(line)) {
      section.whole = true;
      continue;
    }
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (line.startsWith("@@")) section.hunks = true;
    if (hunk) {
      unified.old = Number(hunk[1] ?? 1);
      unified.new = Number(hunk[2] ?? 1);
    }
    section.lines.push(line);
  }
  flush();
  close();
  return targets;
}

export function evaluateEditTool(
  targets: readonly EditTarget[],
  ctx: HookEvalContext,
): RuleVerdict {
  const verdicts: RuleVerdict[] = [];
  const caseInsensitive = isCaseInsensitivePlatform(ctx.platform);

  const aliases = ctx.resolvePath
    ? targets.flatMap((target) => {
        const path = ctx.resolvePath?.(target.path, ctx.cwd);
        return path && path !== target.path ? [{ ...target, path }] : [];
      })
    : [];
  for (const target of [...targets, ...aliases]) {
    const resolved = resolveRepoRelative(target.path, ctx.cwd, ctx.repoRoot, caseInsensitive);
    if (resolved.relPath === null) continue;

    const touchesManagedBlock = detectsManagedBlockTouch(
      target.contentHint,
      target.fullOverwrite,
      target.touchesManagedBlock,
    );
    const cls = classifyProtectedPath(resolved.relPath, ctx.config, {
      caseInsensitive,
      touchesManagedBlock,
    });

    if (cls.kind === "D") {
      verdicts.push(
        makeVerdict(
          "edit-deny-file",
          ctx,
          `Editing D-class protected file '${resolved.relPath}' is denied. ${cls.reason ?? ""}`,
        ),
      );
    } else if (cls.kind === "G") {
      verdicts.push(
        makeVerdict(
          "edit-gate-file",
          ctx,
          `Editing gate file '${resolved.relPath}' affects CI or harness checks. ${protectedPathNextStep("G", cls.pattern, "edit")}`,
        ),
      );
    }
  }

  return selectHighestVerdict(verdicts);
}
