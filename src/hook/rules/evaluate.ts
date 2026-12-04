// Top-level stateless policy evaluators for shell commands and edit tools (Plan 2.1.1 - 2.1.6).
import {
  classifyProtectedPath,
  detectsManagedBlockTouch,
  findProtectedLiteralMention,
  isCaseInsensitivePlatform,
  resolveRepoRelative,
} from "../paths.ts";
import { analyzeShellCommand } from "../shell/expand.ts";
import type { AnalyzedEnvAssignment } from "../shell/types.ts";
import type { EditTarget, HookEvalContext, PreToolDecision, RuleVerdict } from "../types.ts";
import {
  ASK_KEYWORDS,
  DENY_KEYWORDS,
  GIT_REDIRECT_ENV_VARS,
  RULE_TABLE,
  getRuleDecision,
  isGitConfigEnvVar,
} from "./data.ts";
import { evaluateGhCommand } from "./gh.ts";
import { evaluateGitCommand } from "./git.ts";
import {
  evaluateOxlintOrHarnessCommand,
  evaluatePackageManagerCommand,
  evaluateRmAndBulkWriteCommands,
  evaluateWriteTargets,
} from "./pkg-and-fs.ts";

const DECISION_RANK: Readonly<Record<PreToolDecision, number>> = {
  allow: 0,
  "allow-with-notice": 1,
  ask: 2,
  deny: 3,
};

function makeVerdict(
  ruleId: string,
  ctx: HookEvalContext,
  reason: string,
  extra?: { readonly opaqueFallback?: boolean; readonly logNotice?: string },
): RuleVerdict {
  const def = RULE_TABLE[ruleId];
  return {
    ruleId,
    row: def?.row ?? "?",
    decision: getRuleDecision(ruleId, ctx.agent),
    reason,
    ...(extra?.opaqueFallback ? { opaqueFallback: true } : {}),
    ...(extra?.logNotice ? { logNotice: extra.logNotice } : {}),
  };
}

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

/** Check PowerShell-specific destructive/write idioms (Plan 2.4.5). */
function evaluatePowerShellIdioms(
  rawText: string,
  ctx: HookEvalContext,
  verdicts: RuleVerdict[],
): boolean {
  let matched = false;
  if (
    /\bRemove-Item\b/i.test(rawText) &&
    /(?:-Recurse|-r\b)/i.test(rawText) &&
    /(?:^|\s|['"\\/])\.git(?:['"\\/\s]|$)/i.test(rawText)
  ) {
    verdicts.push(
      makeVerdict(
        "shell-write-protected",
        ctx,
        "PowerShell `Remove-Item -Recurse` targeting `.git` is denied.",
        { opaqueFallback: true },
      ),
    );
    matched = true;
  }
  if (/\b(?:Set-Content|Out-File|Add-Content)\b/i.test(rawText)) {
    const hit = findProtectedLiteralMention(rawText, ctx.config);
    if (hit !== null) {
      verdicts.push(
        makeVerdict(
          "shell-write-protected",
          ctx,
          `PowerShell file write targeting protected path '${hit}' is denied.`,
          { opaqueFallback: true },
        ),
      );
      matched = true;
    }
  }
  return matched;
}

function evaluateOpaqueKeywordFallback(
  rawText: string,
  reason: string,
  ctx: HookEvalContext,
  verdicts: RuleVerdict[],
): string | null {
  if (evaluatePowerShellIdioms(rawText, ctx, verdicts)) return null;

  const lower = rawText.toLowerCase();
  for (const kw of DENY_KEYWORDS) {
    if (lower.includes(kw.toLowerCase())) {
      verdicts.push(
        makeVerdict(
          "opaque-deny",
          ctx,
          `Unresolvable shell command (${reason}) matched deny keyword '${kw}' and was denied.`,
          { opaqueFallback: true },
        ),
      );
      return null;
    }
  }

  for (const kw of ASK_KEYWORDS) {
    if (lower.includes(kw.toLowerCase())) {
      verdicts.push(
        makeVerdict(
          "opaque-ask",
          ctx,
          `Unresolvable shell command (${reason}) matched gated keyword '${kw}'.`,
          { opaqueFallback: true },
        ),
      );
      return null;
    }
  }

  return `Allowed opaque command after keyword check (${reason}).`;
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
  const analysis = analyzeShellCommand(command, ctx.cwd);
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

  evaluateWriteTargets(analysis.writeTargets, command, ctx, verdicts);

  let logNotice: string | undefined;
  for (const seg of analysis.opaqueSegments) {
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
export function extractApplyPatchTargets(patchText: string): EditTarget[] {
  const targets: EditTarget[] = [];
  const lines = patchText.replaceAll("\r\n", "\n").split("\n");
  let currentPath: string | null = null;
  let currentSnippet: string[] = [];

  const flush = (): void => {
    if (currentPath !== null) {
      targets.push({
        path: currentPath,
        contentHint: currentSnippet.join("\n"),
      });
    }
    currentPath = null;
    currentSnippet = [];
  };

  for (const line of lines) {
    const match = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/.exec(line);
    if (match?.[1]) {
      flush();
      currentPath = match[1].trim();
      continue;
    }
    const moveMatch = /^\*\*\*\s+Move\s+to:\s+(.+)$/.exec(line);
    if (moveMatch?.[1]) {
      targets.push({ path: moveMatch[1].trim() });
      continue;
    }
    const unifiedMatch = /^(?:\+\+\+|---)\s+[ab]\/(.+)$/.exec(line);
    if (unifiedMatch?.[1] && currentPath === null) {
      targets.push({ path: unifiedMatch[1].trim(), contentHint: patchText });
      continue;
    }
    if (currentPath !== null) {
      currentSnippet.push(line);
    }
  }
  flush();
  return targets;
}

export function evaluateEditTool(
  targets: readonly EditTarget[],
  ctx: HookEvalContext,
): RuleVerdict {
  const verdicts: RuleVerdict[] = [];
  const caseInsensitive = isCaseInsensitivePlatform(ctx.platform);

  for (const target of targets) {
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
          `Editing gate file '${resolved.relPath}' affects CI or harness checks and requires code owner review.`,
        ),
      );
    }
  }

  return selectHighestVerdict(verdicts);
}
