// Opt-in OS sandbox rules for shell commands (`hooks.sandbox` in .harness/config.json).
//
// The pre-bash hook reads a command before it runs and cannot see every way a program writes a
// file (docs/hooks.md, "Known limits"). Claude Code and Codex can also run shell commands in an OS
// sandbox that refuses writes to listed paths. With the option on, `od-harness init` lists the
// D-class protected paths there, so a write the hook does not model still fails.
import { D_CLASS_PATTERNS } from "../hook/paths.ts";
import { record } from "./agent-project.ts";
import { UsageError } from "./git.ts";

export const CODEX_CONFIG = ".codex/config.toml";
const CODEX_PROFILE = "od-harness";
const BLOCK_BEGIN = "# od-harness:begin sandbox";
const BLOCK_END = "# od-harness:end sandbox";

/**
 * D-class paths for the OS sandbox. Git metadata is left to the hook: Git itself writes objects,
 * refs and the index under `.git`, so the sandbox cannot refuse writes there without breaking
 * commits.
 */
export function sandboxPatterns(): string[] {
  return D_CLASS_PATTERNS.filter((pattern) => pattern !== ".git" && !pattern.startsWith(".git/"));
}

function claudePath(pattern: string): string {
  return `./${pattern}`;
}

const CLAUDE_MANAGED = { enabled: true, allowUnsandboxedCommands: false } as const;

/**
 * Merge the sandbox section of `.claude/settings.json`. When enabled, sandboxing is on, the
 * unsandboxed retry is off and the D-class paths are in `filesystem.denyWrite`. When disabled,
 * only what an earlier `init` added is removed.
 */
export function claudeSandbox(
  existing: unknown,
  enabled: boolean,
  file: string,
): Record<string, unknown> | undefined {
  const sandbox = existing === undefined ? {} : record(existing);
  if (!sandbox) throw new UsageError(`${file} sandbox must be an object`);
  const filesystem = sandbox["filesystem"] === undefined ? {} : record(sandbox["filesystem"]);
  if (!filesystem) throw new UsageError(`${file} sandbox.filesystem must be an object`);
  const deny = filesystem["denyWrite"] ?? [];
  if (!Array.isArray(deny) || deny.some((entry: unknown) => typeof entry !== "string")) {
    throw new UsageError(`${file} sandbox.filesystem.denyWrite must be an array of strings`);
  }
  const managed = sandboxPatterns().map(claudePath);
  const userDeny = deny.filter((entry: string) => !managed.includes(entry));
  const denyWrite = enabled ? [...userDeny, ...managed] : userDeny;
  const nextFilesystem: Record<string, unknown> = { ...filesystem };
  delete nextFilesystem["denyWrite"];
  if (denyWrite.length > 0) nextFilesystem["denyWrite"] = denyWrite;
  const rest = { ...sandbox };
  delete rest["filesystem"];
  if (enabled) {
    return { ...rest, ...CLAUDE_MANAGED, filesystem: nextFilesystem };
  }
  // Remove the switches only while they still have the values init wrote.
  for (const [key, value] of Object.entries(CLAUDE_MANAGED)) {
    if (rest[key] === value && deny.some((entry: string) => managed.includes(entry))) {
      delete rest[key];
    }
  }
  const result =
    Object.keys(nextFilesystem).length > 0 ? { ...rest, filesystem: nextFilesystem } : rest;
  return Object.keys(result).length > 0 ? result : undefined;
}

/**
 * Codex accepts `read` only on exact paths and paths ending in `/**`; any other glob may only be
 * `deny`, which also refuses reads. `od-*` skill folders are expanded to the bundled skills.
 * Patterns that remain globs (agent rules, the pnpm store copy, nested installs) stay with the hook.
 */
export function codexPaths(skills: readonly string[]): string[] {
  const paths = new Set<string>();
  for (const pattern of sandboxPatterns()) {
    const expanded = pattern.includes("/skills/od-*")
      ? skills.map((skill) => pattern.replace("od-*", skill))
      : [pattern];
    for (const candidate of expanded) {
      const body = candidate.endsWith("/**") ? candidate.slice(0, -3) : candidate;
      if (/[*?[\]{}]/.test(body)) continue;
      paths.add(candidate);
    }
  }
  // A folder and its `/**` form name the same rule; keep the recursive form only.
  return [...paths].filter((entry) => !paths.has(`${entry}/**`)).toSorted();
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

/** The managed block at the top of `.codex/config.toml`: dotted keys, so no table follows it. */
function codexBlock(skills: readonly string[]): string {
  const prefix = `permissions.${CODEX_PROFILE}`;
  return [
    BLOCK_BEGIN,
    `default_permissions = ${tomlString(CODEX_PROFILE)}`,
    `${prefix}.description = "od-harness: workspace writes except D-class protected files"`,
    `${prefix}.extends = ":workspace"`,
    ...codexPaths(skills).map(
      (entry) => `${prefix}.filesystem.":workspace_roots".${tomlString(entry)} = "read"`,
    ),
    BLOCK_END,
  ].join("\n");
}

/** Insert, refresh or remove the managed block; `undefined` means the file should not exist. */
export function codexConfig(
  existing: string | undefined,
  enabled: boolean,
  skills: readonly string[],
): string | undefined {
  const content = existing ?? "";
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/);
  const begin = lines.findIndex((line) => line.trim() === BLOCK_BEGIN);
  const end = lines.findIndex((line) => line.trim() === BLOCK_END);
  if ((begin === -1) !== (end === -1) || end < begin) {
    throw new UsageError(`${CODEX_CONFIG} has an unmatched od-harness sandbox block`);
  }
  const user = begin === -1 ? lines : [...lines.slice(0, begin), ...lines.slice(end + 1)];
  while (user[0] === "") user.shift();
  if (!enabled) {
    if (begin === -1) return existing;
    const rest = user.join(eol);
    return rest.trim() === "" ? undefined : rest;
  }
  // Top-level keys must precede every table, so the block goes first.
  const body = user.join(eol);
  const block = codexBlock(skills).split("\n").join(eol);
  return body.trim() === "" ? `${block}${eol}` : `${block}${eol}${eol}${body}`;
}
