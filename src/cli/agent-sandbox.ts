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
import { createHash } from "node:crypto";
import { D_CLASS_PATTERNS, normalizePath } from "../hook/paths.ts";
import { record } from "./agent-project.ts";
import { UsageError } from "./git.ts";

export const SANDBOX_RECORD = ".harness/sandbox.generated.json";

/** What init added to `.claude/settings.json` and the values it replaced. */
export interface ClaudeSandboxRecord {
  readonly denyWrite: readonly string[];
  readonly previous: {
    readonly enabled?: unknown;
    readonly allowUnsandboxedCommands?: unknown;
  };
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
/**
 * Prefix of the first `denyWrite` entry init adds, followed by the digest of the Claude part of the
 * record. It names no file. It ties the settings to the record that says how to undo them, so a
 * missing record, or a valid record from another commit, is noticed instead of guessed around.
 */
export const CLAUDE_MARKER = "./.od-harness-sandbox-preset-";
const MARKER_ENTRY = /^\.\/\.od-harness-sandbox-preset-[0-9a-f]{16}$/;

/** Short digest that ties generated settings to the record and content they were made from. */
export function digest(...parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry: unknown) => typeof entry === "string");
}

// Version 1 and unversioned records come from pre-releases with other markers.
const RECORD_VERSION = 2;
const RESTORE = `Restore it and the generated settings from the same commit, or remove what hooks.sandbox added by hand.`;

/** The record init wrote, checked field by field: it decides what turning the option off removes. */
export function parseSandboxRecord(content: string | undefined): SandboxRecord {
  if (content === undefined) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (cause) {
    throw new UsageError(`${SANDBOX_RECORD} is not valid JSON. ${RESTORE}`, {
      cause,
    });
  }
  const value = record(parsed);
  const version = value?.["version"];
  if (
    version !== RECORD_VERSION &&
    (version === undefined || (typeof version === "number" && version < RECORD_VERSION))
  ) {
    throw new UsageError(
      `${SANDBOX_RECORD} comes from a pre-release of hooks.sandbox. Turn the option off with the version that wrote it, then turn it on again with this one.`,
    );
  }
  const claude = record(value?.["claude"]);
  const previous = record(claude?.["previous"]);
  const codex = record(value?.["codex"]);
  const valid =
    value !== undefined &&
    value["version"] === RECORD_VERSION &&
    Object.keys(value).every((key) => ["note", "version", "claude", "codex"].includes(key)) &&
    (value["claude"] !== undefined || value["codex"] !== undefined) &&
    (value["claude"] === undefined ||
      (claude !== undefined &&
        Object.keys(claude).every((key) => key === "denyWrite" || key === "previous") &&
        strings(claude["denyWrite"]) &&
        claude["denyWrite"].every((entry) => entry.startsWith("./")) &&
        previous !== undefined &&
        Object.entries(previous).every(
          ([key, entry]) => key in SWITCHES && typeof entry === "boolean",
        ))) &&
    (value["codex"] === undefined ||
      (codex !== undefined &&
        Object.keys(codex).length === 1 &&
        typeof codex["createdFile"] === "boolean"));
  if (!valid) throw new UsageError(`${SANDBOX_RECORD} is malformed. ${RESTORE}`);
  return value as SandboxRecord;
}

export function sandboxRecordFile(value: SandboxRecord): string | undefined {
  if (!value.claude && !value.codex) return undefined;
  const note =
    "Written by od-harness init for hooks.sandbox: what it added, so turning the option off removes only that.";
  return `${JSON.stringify({ note, version: RECORD_VERSION, ...value }, null, 2)}\n`;
}

/**
 * D-class paths for the OS sandbox: the built-in patterns and the repository's `hooks.denyFiles`,
 * relative to the project root. Git metadata is left to the hooks: Git itself writes objects, refs
 * and the index under `.git`, so the sandbox cannot refuse writes there without breaking commits.
 */
export function sandboxPatterns(denyFiles: readonly string[] = []): string[] {
  // Drive-letter and UNC paths name no file inside the repository.
  const custom = denyFiles
    .filter((pattern) => !/^([a-z]:)?[\\/]{2}|^[a-z]:/i.test(pattern))
    .map((pattern) => normalizePath(pattern).replace(/^\/+/, "").replace(/\/+$/, ""))
    .filter(
      (pattern) =>
        pattern !== "" && pattern !== "." && pattern !== ".." && !pattern.startsWith("../"),
    );
  return [...new Set([...D_CLASS_PATTERNS, ...custom])].filter(
    (pattern) => !/^\.git(\/|$)/i.test(pattern),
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
  // The marker's name is reserved.
  return [...new Set(expandedPatterns(skills, denyFiles))]
    .map((pattern) => `./${pattern}`)
    .filter((entry) => !MARKER_ENTRY.test(entry));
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

/**
 * Settings that would leave the `.git` edit rules dropped without hooks to guard `.git`: shared
 * and local settings, including the main checkout's local settings that Claude Code reads in a
 * linked worktree. Returns notes for local choices that change what the preset does.
 */
export function checkClaudeSandboxPreconditions(
  settings: readonly (readonly [string, Record<string, unknown> | undefined])[],
): string[] {
  const notes: string[] = [];
  for (const [name, value] of settings) {
    if (value?.["disableAllHooks"] === true) {
      throw new UsageError(
        `Remove disableAllHooks from ${name} before turning on the Claude Code sandbox in hooks.sandbox: the sandbox leaves .git to the hooks.`,
      );
    }
    const sandbox = record(value?.["sandbox"]);
    if (sandbox?.["enabled"] === false && name !== settings[0]?.[0]) {
      notes.push(
        `${name} turns the Claude Code sandbox off for this checkout; the hooks still apply.`,
      );
    }
  }
  return notes;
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
  const deny = record(sandbox?.["filesystem"])?.["denyWrite"];
  const markers = strings(deny) ? deny.filter((entry) => MARKER_ENTRY.test(entry)) : [];
  const expected = previous && `${CLAUDE_MARKER}${digest(previous)}`;
  if (markers.length !== (expected ? 1 : 0) || (expected && markers[0] !== expected)) {
    throw new UsageError(
      `${SANDBOX_RECORD} does not match the sandbox settings in ${file}. ${RESTORE}`,
    );
  }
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
    if (filesystem && strings(deny)) {
      const kept = deny.filter(
        (entry) => entry !== expected && !previous.denyWrite.includes(entry),
      );
      const nextFilesystem: Record<string, unknown> = {
        ...filesystem,
        denyWrite: kept,
      };
      if (kept.length === 0) delete nextFilesystem["denyWrite"];
      if (Object.keys(nextFilesystem).length === 0) delete rest["filesystem"];
      else rest["filesystem"] = nextFilesystem;
    }
    return {
      value: Object.keys(rest).length === 0 ? undefined : rest,
      record: undefined,
    };
  }
  if (!sandbox) throw new UsageError(`${file} sandbox must be an object`);
  const filesystem = sandbox["filesystem"] === undefined ? {} : record(sandbox["filesystem"]);
  if (!filesystem) throw new UsageError(`${file} sandbox.filesystem must be an object`);
  const stored = filesystem["denyWrite"] ?? [];
  if (!strings(stored)) {
    throw new UsageError(`${file} sandbox.filesystem.denyWrite must be an array of strings`);
  }
  for (const key of Object.keys(SWITCHES)) {
    if (sandbox[key] !== undefined && typeof sandbox[key] !== "boolean") {
      throw new UsageError(`${file} sandbox.${key} must be true or false`);
    }
  }
  const current = stored.filter((entry) => entry !== expected);
  const ours = new Set(previous?.denyWrite ?? []);
  // Entries an earlier init added that are no longer D-class paths.
  const base = current.filter((entry) => !ours.has(entry) || paths.includes(entry));
  const added = paths.filter((entry) => ours.has(entry) || !base.includes(entry));
  const previousSwitches =
    previous?.previous ??
    Object.fromEntries(
      Object.keys(SWITCHES)
        .filter((key) => sandbox[key] !== undefined)
        .map((key) => [key, sandbox[key]]),
    );
  const next: ClaudeSandboxRecord = { denyWrite: added, previous: previousSwitches };
  return {
    value: {
      ...sandbox,
      ...SWITCHES,
      filesystem: {
        ...filesystem,
        // The user's entries, the marker, then the entries init added.
        denyWrite: [
          ...base.filter((entry) => !added.includes(entry)),
          `${CLAUDE_MARKER}${digest(next)}`,
          ...added,
        ],
      },
    },
    record: next,
  };
}
