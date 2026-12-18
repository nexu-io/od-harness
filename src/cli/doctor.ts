import { existsSync, lstatSync } from "node:fs";
import path from "node:path";
import { HookIO } from "../hook/runtime/io.ts";
import { upgradeHookConfig } from "../hook/runtime/repository.ts";
import {
  CODEX_HOOKS,
  HARNESS_PACKAGE,
  parseProjectJson,
  projectRoot,
  readProjectFile,
} from "./agent-project.ts";
import { SANDBOX_RECORD } from "./agent-sandbox.ts";
import { checkCodexTrust } from "./codex-hooks.ts";
import { readHarnessHooks, unknownConfigKeyNotes } from "./config.ts";
import { guardrailLines, guardrailStatus, type Guardrail } from "./guardrails.ts";
import { declaredHarnessVersions } from "./harness-source.ts";
import { checkGateTool } from "./gate-tools.ts";
import { EnvironmentError } from "./git.ts";
import { runInit } from "./init.ts";
import { checkBreakingDefaults } from "./upgrade-defaults.ts";
import { readVerifyConfig } from "./verify-config.ts";
import type { TextOutcome } from "./diagnostic.ts";
import { shellCommand } from "./verify-process.ts";

function checkInstallation(root: string): string[] {
  const file = `node_modules/${HARNESS_PACKAGE}/package.json`;
  const content = readProjectFile(root, file);
  if (content === undefined) {
    return [`${HARNESS_PACKAGE} is missing. Run npm ci or pnpm install --frozen-lockfile.`];
  }
  const manifest = parseProjectJson(content, file);
  const versions = declaredHarnessVersions(root);
  if (versions.length === 0 || versions.some((version) => !version)) {
    return [`Pin ${HARNESS_PACKAGE} to an exact npm version in package.json or the pnpm catalog.`];
  }
  if (
    manifest["name"] !== HARNESS_PACKAGE ||
    versions.some((version) => version !== manifest["version"])
  ) {
    return [
      `Installed ${HARNESS_PACKAGE} does not match the declared version (${[...new Set(versions)].join(", ")}). Reinstall from the lockfile.`,
    ];
  }
  return [];
}

function spotlightNote(root: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== "darwin") return undefined;
  try {
    if (!lstatSync(path.join(root, ".git"), { throwIfNoEntry: false })?.isFile()) return undefined;
    const marker = ".metadata_never_index";
    const parentMarker = path.join(path.dirname(root), marker);
    if (existsSync(path.join(root, marker)) || existsSync(parentMarker)) return undefined;
    return `Reduce Spotlight indexing during parallel worktree runs with \`${shellCommand("touch", [parentMarker])}\`.`;
  } catch {
    // fail-open: the advisory cannot block doctor if worktree metadata is unreadable.
    return undefined;
  }
}

function agyLauncherFile(root: string): boolean {
  try {
    return !!lstatSync(path.join(root, ".agents/hooks.json"), { throwIfNoEntry: false })?.isFile();
  } catch {
    // fail-open: the agy note is advisory; `.agents` as a file or unreadable must not stop doctor.
    return false;
  }
}

/** Generated files `doctor --upgrade` did not look for before: finding only these only warns. */
const LATER_MARKERS = [
  ".agents/skills/od-feature-intake",
  ".claude/skills/od-feature-intake",
  SANDBOX_RECORD,
];

function laterMarker(root: string): boolean {
  return LATER_MARKERS.some((file) => {
    try {
      return !!lstatSync(path.join(root, file), { throwIfNoEntry: false });
    } catch {
      // fail-open: these markers only add a warning, so an unreadable path counts as absent.
      return false;
    }
  });
}

/** Drift found through a later marker alone, reported as warnings with the exit code unchanged. */
function laterMarkerDrift(root: string, notes: string[]): void {
  let problems: string[];
  try {
    const drift = runInit(root, "drift");
    if (drift.ok) {
      notes.push(...drift.notes, "Generated agent files are current.");
      return;
    }
    problems = drift.errors;
  } catch (error) {
    // fail-open: before these markers existed doctor skipped this checkout; keep its exit code.
    problems = [(error as Error).message];
  }
  notes.push(
    ...problems.map((problem) => `Warning: ${problem}`),
    "Warning: only generated skills or the sandbox record remain. Run od-harness init --check to check the agent setup.",
  );
}

export async function runDoctor(
  cwd: string,
  platform: NodeJS.Platform = process.platform,
): Promise<{ ok: boolean; errors: string[]; notes: string[]; guardrails: Guardrail[] }> {
  const root = projectRoot(cwd);
  const errors = checkInstallation(root);
  const installed = errors.length === 0;
  const notes = installed ? [`${HARNESS_PACKAGE} is installed at the declared version.`] : [];
  if (agyLauncherFile(root)) {
    notes.push(
      'agy 1.5.31+ runs hooks in scratch/ without an attached workspace. If you see "Hooks are inactive", attach the project workspace, install locked dependencies and rerun doctor from the project root. Doctor cannot confirm hooks ran in that session.',
    );
  }
  let codexTrusted: boolean | null = null;
  try {
    const trustErrors = await checkCodexTrust(root);
    errors.push(...trustErrors);
    codexTrusted = trustErrors.length === 0;
    if (codexTrusted) notes.push("Codex project hooks are enabled and trusted.");
  } catch (error) {
    errors.push(
      `Could not inspect Codex trust (${(error as Error).message}). Check that Codex CLI with hooks/list is on PATH.`,
    );
  }
  const advisory = spotlightNote(root, platform);
  if (advisory) notes.push(advisory);
  let guardrails: Guardrail[] = [];
  try {
    const hooks = readHarnessHooks(root);
    notes.push(modeNote(hooks.mode), ...unknownConfigKeyNotes(root));
    guardrails = guardrailStatus(root, hooks, installed, codexTrusted);
    notes.push(...guardrailLines(guardrails));
    checkBreakingDefaults(root, hooks, notes);
  } catch (error) {
    // fail-open: The guardrail summary is advisory; doctor's checks above decide the exit code.
    notes.push(`Could not summarize guardrails (${(error as Error).message}).`);
  }
  return { ok: errors.length === 0, errors, notes, guardrails };
}

function modeNote(mode: string | undefined): string {
  return `hooks.mode: ${mode ?? "enforce (default)"} (the project where the agent starts determines the mode).`;
}

export function runUpgradeDoctor(
  cwd: string,
  extra: { clones?: boolean; unused?: boolean },
): TextOutcome {
  const root = projectRoot(cwd);
  const errors = checkInstallation(root);
  const verify = readVerifyConfig(root);
  const { active, policy } = upgradeHookConfig(new HookIO(10_000), root);
  const notes = [modeNote(policy.mode), ...unknownConfigKeyNotes(root)];
  if (!errors.length) notes.push(`${HARNESS_PACKAGE} is installed at the declared version.`);
  for (const [gate, tool] of [
    ["clones", "jscpd"],
    ["unused", "knip"],
  ] as const) {
    if (!verify[gate] && !extra[gate]) continue;
    try {
      notes.push(checkGateTool(root, tool));
    } catch (error) {
      if (!(error instanceof EnvironmentError)) throw error;
      errors.push(error.message);
    }
  }
  checkBreakingDefaults(root, active, notes, { errors, policy });
  const markers = [
    ".codex/rules/od-harness.rules",
    ".agents/skills/od-pre-pr-review",
    ".claude/skills/od-pre-pr-review",
  ];
  const generated = markers.some((file) =>
    lstatSync(path.join(root, file), { throwIfNoEntry: false }),
  );
  const hasLauncher = () =>
    [CODEX_HOOKS, ".agents/hooks.json", ".claude/settings.json"].some(
      (file) =>
        lstatSync(path.join(root, file), { throwIfNoEntry: false })?.isFile() &&
        readProjectFile(root, file)?.includes(HARNESS_PACKAGE),
    );
  if (generated || hasLauncher()) {
    const drift = runInit(root, "drift");
    errors.push(...drift.errors);
    notes.push(...drift.notes);
    if (drift.ok) notes.push("Generated agent files are current.");
  } else if (laterMarker(root)) {
    laterMarkerDrift(root, notes);
  } else {
    notes.push("No generated agent files detected. Skipped agent configuration.");
  }
  notes.push(
    "Codex trust was not checked. For agent installations, also run od-harness init --check and od-harness doctor.",
  );
  return { ok: errors.length === 0, errors, notes };
}
