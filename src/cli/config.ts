// .harness/config.json: owner-reviewed settings shared by the od-harness commands.
//
//   { "size": { "ignore": ["studio/src/generated/**"] },
//     "clones": { "ignore": ["**/templates/**"] } }
import { constants, lstatSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { HookConfig } from "../hook/types.ts";
import { EnvironmentError } from "./git.ts";

export const HARNESS_CONFIG = ".harness/config.json";

export class HarnessConfigError extends EnvironmentError {}

export interface HarnessConfig {
  /** Path patterns `od-harness size` does not count (see compilePathPatterns). */
  sizeIgnore: string[];
  /** Every glob `od-harness clones` leaves out: od-harness has no jscpd ignore list of its own. */
  clonesIgnore: string[];
}

export interface EvidenceRule {
  id: string;
  kind: string;
  paths: string[];
  run: string;
  ci: boolean;
}

export interface HarnessHooks extends HookConfig {
  readonly evidence?: EvidenceRule[];
  readonly independentReview?: boolean;
  /** Agents whose OS sandbox `od-harness init` configures for shell commands (docs/sandbox.md). */
  readonly sandbox?: readonly SandboxAgent[];
  readonly stopCommand?: readonly [string, ...string[]];
  readonly base?: string;
  readonly history?: boolean;
  /** Paths whose changes Stop reports in an advisory notice (docs/hooks.md#watched-files). */
  readonly watchFiles?: readonly string[];
}

/** `hooks.watchFiles: true`: tests, test data and the configuration that decides whether checks pass. */
export const DEFAULT_WATCH_FILES: readonly string[] = [
  "**/*.test.*",
  "**/*.spec.*",
  "**/__tests__/**",
  "**/test/**",
  "**/tests/**",
  "**/__snapshots__/**",
  "**/*.snap",
  "**/fixtures/**",
  "**/testdata/**",
  "**/golden/**",
  ".harness/**",
  ".oxlintrc.json",
  "oxlint-suppressions.json",
  "**/vitest.config.*",
  "**/vitest.workspace.*",
  "**/jest.config.*",
  "**/playwright.config.*",
  "**/tsconfig*.json",
  "knip.json",
  ".github/workflows/**",
];

const EXAMPLE = `{"size": {"ignore": ["path/pattern/**"]}, "clones": {"ignore": ["**/generated/**"]}}`;

function patterns(config: Record<string, unknown>, section: string): string[] | undefined {
  const value = config[section];
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new HarnessConfigError(
      `${HARNESS_CONFIG}: "${section}" must be an object, as in ${EXAMPLE}`,
    );
  }
  const ignore = (value as { ignore?: unknown }).ignore ?? undefined;
  if (ignore === undefined) return undefined;
  if (!Array.isArray(ignore) || !ignore.every((p) => typeof p === "string")) {
    throw new HarnessConfigError(
      `${HARNESS_CONFIG}: ${section}.ignore must be an array of path patterns`,
    );
  }
  return ignore as string[];
}

export function readHarnessSettings(
  cwd: string,
  isTracked?: () => boolean,
): Record<string, unknown> {
  const file = path.join(cwd, HARNESS_CONFIG);
  let config: unknown;
  try {
    if (!statSync(file).isFile())
      throw new HarnessConfigError(`${HARNESS_CONFIG} must be a regular file`);
    config = JSON.parse(
      readFileSync(file, { encoding: "utf8", flag: constants.O_RDONLY | constants.O_NONBLOCK }),
    );
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code === "ENOENT" &&
      !lstatSync(file, { throwIfNoEntry: false })
    ) {
      if (isTracked?.()) {
        throw new HarnessConfigError(
          `Tracked ${HARNESS_CONFIG} is missing. Ask a maintainer to restore it`,
        );
      }
      return {};
    }
    if (error instanceof HarnessConfigError) throw error;
    const reason = String(error).replace(/[\r\n]+/g, " ");
    throw new HarnessConfigError(
      `${HARNESS_CONFIG} is not valid JSON or could not be read (${reason}). Expected ${EXAMPLE}.`,
    );
  }
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    throw new HarnessConfigError(
      `${HARNESS_CONFIG} must be a JSON object, for example ${EXAMPLE}.`,
    );
  }
  return config as Record<string, unknown>;
}

export function readHarnessConfig(cwd: string): HarnessConfig {
  const record = readHarnessSettings(cwd);
  return {
    sizeIgnore: patterns(record, "size") ?? [],
    clonesIgnore: patterns(record, "clones") ?? [],
  };
}

export function readCommentsIgnore(cwd: string): string[] {
  const record = readHarnessSettings(cwd);
  return patterns(record, "comments") ?? patterns(record, "clones") ?? [];
}

function strings(value: unknown, field: string): string[] {
  if (
    !Array.isArray(value) ||
    !value.every((item) => typeof item === "string" && item.length > 0)
  ) {
    throw new HarnessConfigError(
      `${HARNESS_CONFIG}: hooks.${field} must contain only non-empty strings`,
    );
  }
  return value as string[];
}

const SANDBOX_AGENTS = ["claude", "codex"] as const;
type SandboxAgent = (typeof SANDBOX_AGENTS)[number];

function sandboxAgents(value: unknown): SandboxAgent[] {
  if (value === true) return [...SANDBOX_AGENTS];
  if (value === false) return [];
  if (
    Array.isArray(value) &&
    value.every((agent) => SANDBOX_AGENTS.includes(agent as SandboxAgent))
  ) {
    return SANDBOX_AGENTS.filter((agent) => value.includes(agent));
  }
  throw new HarnessConfigError(
    `${HARNESS_CONFIG}: hooks.sandbox must be a boolean or a list of "claude" and "codex"`,
  );
}

export function evidenceRules(verify: unknown): EvidenceRule[] {
  const entries = (verify as { evidence?: unknown } | null)?.evidence;
  if (entries === undefined) return [];
  if (!Array.isArray(entries))
    throw new HarnessConfigError(`${HARNESS_CONFIG}: verify.evidence must be an array`);
  const ids = new Set<string>();
  return entries.map((value: unknown, i) => {
    const { id, kind, paths, run, ci = false } = (value ?? {}) as Record<string, unknown>;
    const key = `${HARNESS_CONFIG}: verify.evidence[${i}]`;
    if (typeof id !== "string" || !/^[\w-][\w.-]{0,79}$/.test(id) || ids.has(id))
      throw new HarnessConfigError(
        `${key}.id must be a unique file name (1-80 letters, digits, _, - or .)`,
      );
    ids.add(id);
    if (typeof kind !== "string" || !/^[\w-]{1,64}$/.test(kind))
      throw new HarnessConfigError(`${key}.kind must be a short name (letters, digits, _ or -)`);
    if (
      !Array.isArray(paths) ||
      !paths.length ||
      !paths.every(
        (p) =>
          typeof p === "string" && p.trim() && !/[{}[\]\\\0]|^!|^\/|(?:^|\/)\.\.(?:\/|$)/.test(p),
      )
    )
      throw new HarnessConfigError(
        `${key}.paths must list repository-relative patterns using *, ** or ?`,
      );
    if (typeof run !== "string" || !run.trim() || run.includes("\0"))
      throw new HarnessConfigError(`${key}.run must be a non-empty command`);
    if (typeof ci !== "boolean") throw new HarnessConfigError(`${key}.ci must be a boolean`);
    return { id, kind, paths, run, ci };
  });
}

/** Top-level sections of .harness/config.json that an od-harness command reads. */
export const HARNESS_CONFIG_KEYS: readonly string[] = [
  "agents",
  "agentsDocs",
  "clones",
  "comments",
  "hooks",
  "openapiCompat",
  "size",
  "verify",
];

/** Keys under `hooks` that readHarnessHooks reads. */
const HARNESS_HOOK_KEYS: readonly string[] = [
  "attributionMarkers",
  "denyDeepPackageScripts",
  "denyFiles",
  "gateFiles",
  "history",
  "independentReview",
  "integrationBranches",
  "kubeWriteContexts",
  "mode",
  "sandbox",
  "secretIgnorePaths",
  "stopCommand",
  "watchFiles",
];

/** A key as it can appear on one output line: control characters are escaped. */
export function printableKey(key: string): string {
  return key.replace(
    /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/** Unknown top-level and `hooks.*` keys, as dotted paths. */
function unknownConfigKeys(settings: Record<string, unknown>): string[] {
  const unknown = Object.keys(settings)
    .filter((key) => !HARNESS_CONFIG_KEYS.includes(key))
    .map(printableKey);
  const { hooks } = settings;
  if (typeof hooks === "object" && hooks !== null && !Array.isArray(hooks)) {
    for (const key of Object.keys(hooks)) {
      if (!HARNESS_HOOK_KEYS.includes(key)) unknown.push(`hooks.${printableKey(key)}`);
    }
  }
  return unknown;
}

/**
 * Advisory notes for keys no command reads (a typo, or a key a newer od-harness added). Hooks
 * ignore unknown keys so that a linked worktree or an older install keeps working; doctor and
 * init --check only point them out.
 */
export function unknownConfigKeyNotes(cwd: string): string[] {
  return unknownConfigKeys(readHarnessSettings(cwd)).map(
    (key) =>
      `Warning: ${HARNESS_CONFIG} has unknown key ${key}, which od-harness ignores. Fix the spelling (docs/hooks.md and docs/verify.md list the keys) or upgrade od-harness if a newer version added it.`,
  );
}

// Unknown `hooks.*` keys are ignored here on purpose (see unknownConfigKeyNotes).
export function readHarnessHooks(cwd: string, isTracked?: () => boolean): HarnessHooks {
  const { hooks, verify } = readHarnessSettings(cwd, isTracked);
  const result: {
    mode?: NonNullable<HookConfig["mode"]>;
    evidence?: EvidenceRule[];
    integrationBranches?: string[];
    kubeWriteContexts?: string[];
    gateFiles?: string[];
    denyFiles?: string[];
    independentReview?: boolean;
    denyDeepPackageScripts?: boolean;
    attributionMarkers?: string[];
    sandbox?: SandboxAgent[];
    stopCommand?: [string, ...string[]];
    base?: string;
    secretIgnorePaths?: string[];
    history?: boolean;
    watchFiles?: readonly string[];
  } = {};
  const evidence = evidenceRules(verify);
  if (evidence.length) result.evidence = evidence;
  if (hooks !== undefined) {
    if (typeof hooks !== "object" || hooks === null || Array.isArray(hooks)) {
      throw new HarnessConfigError(`${HARNESS_CONFIG}: hooks must be an object`);
    }
    const fields = hooks as Record<string, unknown>;
    if (fields.mode !== undefined) {
      if (fields.mode !== "enforce" && fields.mode !== "advisory") {
        throw new HarnessConfigError(
          `${HARNESS_CONFIG}: hooks.mode must be "enforce" or "advisory"`,
        );
      }
      result.mode = fields.mode;
    }
    for (const key of [
      "integrationBranches",
      "kubeWriteContexts",
      "gateFiles",
      "denyFiles",
    ] as const) {
      if (fields[key] !== undefined) result[key] = strings(fields[key], key);
    }
    for (const key of ["independentReview", "denyDeepPackageScripts"] as const) {
      if (fields[key] === undefined) continue;
      if (typeof fields[key] !== "boolean") {
        throw new HarnessConfigError(`${HARNESS_CONFIG}: hooks.${key} must be a boolean`);
      }
      result[key] = fields[key];
    }
    if (fields.attributionMarkers !== undefined)
      result.attributionMarkers = strings(fields.attributionMarkers, "attributionMarkers");
    if (fields.sandbox !== undefined) result.sandbox = sandboxAgents(fields.sandbox);
    if (fields.secretIgnorePaths !== undefined)
      result.secretIgnorePaths = strings(fields.secretIgnorePaths, "secretIgnorePaths");
    if (fields.history === true) result.history = true;
    if (fields.watchFiles === true) result.watchFiles = DEFAULT_WATCH_FILES;
    else if (Array.isArray(fields.watchFiles)) {
      result.watchFiles = strings(fields.watchFiles, "watchFiles");
      if (result.watchFiles.some((pattern) => /[{}[\]]|^!/.test(pattern))) {
        throw new HarnessConfigError(
          `${HARNESS_CONFIG}: hooks.watchFiles patterns support only *, ** and ?; list each alternative as its own pattern`,
        );
      }
    } else if (fields.watchFiles !== undefined && fields.watchFiles !== false) {
      throw new HarnessConfigError(
        `${HARNESS_CONFIG}: hooks.watchFiles must be a boolean or a list of path patterns`,
      );
    }
    if (fields.stopCommand !== undefined) {
      const command: unknown = fields.stopCommand;
      if (
        !Array.isArray(command) ||
        !command[0] ||
        !command.every((arg) => typeof arg === "string" && !arg.includes("\0"))
      ) {
        throw new HarnessConfigError(
          `${HARNESS_CONFIG}: hooks.stopCommand must be a non-empty executable and a list of string arguments`,
        );
      }
      result.stopCommand = command as [string, ...string[]];
    }
  }
  const base = (verify as { base?: unknown } | null | undefined)?.base;
  if (base !== undefined) {
    if (typeof base !== "string" || base.trim() === "" || base.startsWith("-")) {
      throw new HarnessConfigError(`${HARNESS_CONFIG}: verify.base must be a git ref`);
    }
    result.base = base;
  }
  return result;
}
