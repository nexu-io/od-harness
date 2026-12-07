// Opt-in OS sandbox rules for shell commands (`hooks.sandbox` in .harness/config.json).
//
// The pre-bash hook reads a command before it runs and cannot see every way a program writes a
// file (docs/hooks.md, "Known limits"). Claude Code and Codex can also run shell commands in an OS
// sandbox that refuses writes to listed paths. With the option on, `od-harness init` merges the
// D-class protected paths into the existing configuration, so a write the hook does not model
// still fails.
//
// init records what it added in SANDBOX_RECORD. Turning the option off removes exactly that and
// restores the switches it changed; settings it did not add are never removed or rewritten.
import { D_CLASS_PATTERNS, normalizePath } from "../hook/paths.ts";
import { record } from "./agent-project.ts";
import { UsageError } from "./git.ts";

export const SANDBOX_RECORD = ".harness/sandbox.generated.json";
const CLAUDE_SETTINGS_LOCAL = ".claude/settings.local.json";

/** What init added to `.claude/settings.json` and the values it replaced. */
export interface ClaudeSandboxRecord {
  readonly denyWrite: readonly string[];
  readonly previous: { readonly enabled?: unknown; readonly allowUnsandboxedCommands?: unknown };
}

export interface CodexSandboxRecord {
  /** init created the file, so it may delete it once nothing else is left. */
  readonly createdFile: boolean;
}

export interface SandboxRecord {
  readonly claude?: ClaudeSandboxRecord;
  readonly codex?: CodexSandboxRecord;
}

const SWITCHES = { enabled: true, allowUnsandboxedCommands: false } as const;

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry: unknown) => typeof entry === "string");
}

export function parseSandboxRecord(content: string | undefined): SandboxRecord {
  if (content === undefined) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (cause) {
    throw new UsageError(`${SANDBOX_RECORD} is not valid JSON. Run od-harness init again.`, {
      cause,
    });
  }
  const value = record(parsed);
  const claude = record(value?.["claude"]);
  const codex = record(value?.["codex"]);
  if (
    !value ||
    (value["claude"] !== undefined &&
      (!claude || !strings(claude["denyWrite"]) || !record(claude["previous"]))) ||
    (value["codex"] !== undefined && typeof codex?.["createdFile"] !== "boolean")
  ) {
    throw new UsageError(`${SANDBOX_RECORD} is malformed. Restore it from version control.`);
  }
  return value as SandboxRecord;
}

export function sandboxRecordFile(value: SandboxRecord): string | undefined {
  if (!value.claude && !value.codex) return undefined;
  const note =
    "Written by od-harness init for hooks.sandbox: what it added, so turning the option off removes only that.";
  return `${JSON.stringify({ note, ...value }, null, 2)}\n`;
}

/**
 * D-class paths for the OS sandbox: the built-in patterns and the repository's `hooks.denyFiles`,
 * relative to the project root. Git metadata is left to the hooks: Git itself writes objects, refs
 * and the index under `.git`, so the sandbox cannot refuse writes there without breaking commits.
 */
export function sandboxPatterns(denyFiles: readonly string[] = []): string[] {
  const custom = denyFiles
    .map((pattern) => normalizePath(pattern).replace(/^\/+/, "").replace(/\/+$/, ""))
    .filter((pattern) => pattern !== "." && pattern !== ".." && !pattern.startsWith("../"));
  return [...new Set([...D_CLASS_PATTERNS, ...custom])].filter(
    (pattern) => pattern !== ".git" && !pattern.startsWith(".git/"),
  );
}

/** Built-in `od-*` skill folders expanded to the bundled skills, so they need no wildcard. */
function expandedPatterns(skills: readonly string[], denyFiles: readonly string[]): string[] {
  return sandboxPatterns(denyFiles).flatMap((pattern) =>
    D_CLASS_PATTERNS.includes(pattern) && /^\.(agents|claude)\/skills\/od-\*/.test(pattern)
      ? skills.map((skill) => pattern.replace("od-*", skill))
      : [pattern],
  );
}

function isPortable(entry: string): boolean {
  const body = entry.endsWith("/**") ? entry.slice(0, -3) : entry;
  return !/[*?[\]{}]/.test(body);
}

/** Paths for `sandbox.filesystem.denyWrite`. Linux and WSL2 read wildcards other than `/**` literally. */
export function claudePaths(
  skills: readonly string[],
  denyFiles: readonly string[] = [],
): string[] {
  return [...new Set(expandedPatterns(skills, denyFiles))].map((pattern) => `./${pattern}`);
}

/**
 * Codex accepts `read` only on exact paths and paths ending in `/**`; any other glob may only be
 * `deny`, which also refuses reads. Those patterns stay with the hook.
 */
export function codexPaths(skills: readonly string[], denyFiles: readonly string[] = []): string[] {
  const paths = new Set(expandedPatterns(skills, denyFiles).filter(isPortable));
  // A folder and its `/**` form name the same rule; keep the recursive form only.
  return [...paths].filter((entry) => !paths.has(`${entry}/**`)).toSorted();
}

/** Settings that would leave the `.git` edit rules dropped without hooks to guard `.git`. */
export function checkClaudeSandboxPreconditions(
  shared: Record<string, unknown>,
  local: Record<string, unknown> | undefined,
  file: string,
): void {
  for (const [name, settings] of [
    [file, shared],
    [CLAUDE_SETTINGS_LOCAL, local],
  ] as const) {
    if (settings?.["disableAllHooks"] === true) {
      throw new UsageError(
        `Remove disableAllHooks from ${name} before turning on the Claude Code sandbox in hooks.sandbox: the sandbox leaves .git to the hooks.`,
      );
    }
  }
}

/**
 * Merge the sandbox preset into the `sandbox` key of `.claude/settings.json`, or undo what an
 * earlier `init` added. `value` is the new key (`undefined` removes it).
 */
export function claudeSandbox(
  existing: unknown,
  enabled: boolean,
  previous: ClaudeSandboxRecord | undefined,
  paths: readonly string[],
  file: string,
): { value: unknown; record: ClaudeSandboxRecord | undefined } {
  const sandbox = existing === undefined ? {} : record(existing);
  if (!enabled) {
    // Nothing was added, or the key is no longer an object init could have merged into.
    if (!previous || !sandbox) return { value: existing, record: undefined };
    const rest: Record<string, unknown> = { ...sandbox };
    for (const [key, value] of Object.entries(SWITCHES)) {
      if (rest[key] !== value) continue;
      const before = previous.previous[key as keyof typeof SWITCHES];
      if (before === undefined) delete rest[key];
      else rest[key] = before;
    }
    const filesystem = record(rest["filesystem"]);
    const deny = filesystem?.["denyWrite"];
    if (filesystem && strings(deny)) {
      const kept = deny.filter((entry) => !previous.denyWrite.includes(entry));
      const nextFilesystem: Record<string, unknown> = { ...filesystem, denyWrite: kept };
      if (kept.length === 0) delete nextFilesystem["denyWrite"];
      if (Object.keys(nextFilesystem).length === 0) delete rest["filesystem"];
      else rest["filesystem"] = nextFilesystem;
    }
    return { value: Object.keys(rest).length === 0 ? undefined : rest, record: undefined };
  }
  if (!sandbox) throw new UsageError(`${file} sandbox must be an object`);
  const filesystem = sandbox["filesystem"] === undefined ? {} : record(sandbox["filesystem"]);
  if (!filesystem) throw new UsageError(`${file} sandbox.filesystem must be an object`);
  if (filesystem["disabled"] === true) {
    throw new UsageError(
      `${file} sets sandbox.filesystem.disabled, which turns off the write rules hooks.sandbox adds. Remove it or leave "claude" out of hooks.sandbox.`,
    );
  }
  const deny = filesystem["denyWrite"] ?? [];
  if (!strings(deny)) {
    throw new UsageError(`${file} sandbox.filesystem.denyWrite must be an array of strings`);
  }
  const ours = new Set(previous?.denyWrite ?? []);
  // Entries an earlier init added that are no longer D-class paths.
  const base = deny.filter((entry) => !ours.has(entry) || paths.includes(entry));
  const added = paths.filter((entry) => ours.has(entry) || !base.includes(entry));
  const previousSwitches =
    previous?.previous ??
    Object.fromEntries(
      Object.keys(SWITCHES)
        .filter((key) => sandbox[key] !== undefined)
        .map((key) => [key, sandbox[key]]),
    );
  return {
    value: {
      ...sandbox,
      ...SWITCHES,
      filesystem: {
        ...filesystem,
        denyWrite: [...base, ...paths.filter((entry) => !base.includes(entry))],
      },
    },
    record: { denyWrite: added, previous: previousSwitches },
  };
}
