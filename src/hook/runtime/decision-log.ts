import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readdirSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { hookLogMode } from "../../cli/child-env.ts";
import { RULE_TABLE } from "../rules/data.ts";
import type { AgentKind, HookOutcome, NormalizedHookInput, PreToolDecision } from "../types.ts";
import { canonicalPath, missing } from "./io.ts";
import { canonicalFile, inside } from "./repository.ts";
import { stateDirectory } from "./state.ts";

export const DECISION_LOG_DAYS = 14;
const MAX_LOG_BYTES = 5 * 1024 * 1024;
const MAX_COMMAND_CHARS = 2_000;

export function decisionLogName(now: number, daysAgo = 0): string {
  const day = new Date(now - daysAgo * 86_400_000).toISOString().slice(0, 10);
  return `decisions-${day}.jsonl`;
}

function openLogFile(file: string, access: number): { fd: number; size: number } {
  const fd = openSync(file, access | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))
    ) {
      throw new Error("Hook decision log must be a private regular file owned by the current user");
    }
    return { fd, size: stat.size };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export function openDecisionLog(
  file: string,
  append = false,
): { fd: number; size: number; created: boolean } {
  if (!append) return { ...openLogFile(file, constants.O_RDONLY), created: false };
  const access = constants.O_WRONLY | constants.O_APPEND;
  try {
    return { ...openLogFile(file, access), created: false };
  } catch (error) {
    if (!missing(error)) throw error;
  }
  try {
    return {
      ...openLogFile(file, access | constants.O_CREAT | constants.O_EXCL),
      created: true,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return { ...openLogFile(file, access), created: false };
  }
}

function pruneLogs(dir: string, now: number): void {
  const oldest = decisionLogName(now, DECISION_LOG_DAYS - 1);
  for (const name of readdirSync(dir)) {
    if (name < oldest && /^decisions-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)) {
      try {
        unlinkSync(path.join(dir, name));
      } catch {
        // fail-open: Try the remaining expired logs.
      }
    }
  }
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function repositoryDigest(root: string): string {
  let resolved = path.resolve(root);
  try {
    resolved = realpathSync.native(resolved);
  } catch {
    // fail-open: Hash the resolved path when the root cannot be canonicalized.
  }
  return sha256(resolved);
}

/**
 * The same file gets the same hash from every agent: Claude Code and Antigravity send absolute
 * paths, Codex patches name them relative to the working directory.
 */
function editKey(cwd: string, repoRoot: string | undefined, file: string): string {
  if (!cwd || !path.isAbsolute(cwd)) return file;
  try {
    const resolved = canonicalFile(cwd, file);
    return (repoRoot === undefined ? null : inside(canonicalPath(repoRoot), resolved)) ?? resolved;
  } catch {
    // fail-open: Hash the path as the agent sent it when it cannot be resolved.
    return file;
  }
}

function decisionDetails(outcome: HookOutcome | undefined): {
  decision: PreToolDecision;
  ruleId: string;
  reason: string;
} {
  switch (outcome?.decision) {
    case "allow":
      return { decision: "allow", ruleId: "allow", reason: "No hook rule intervened." };
    case "allow-with-notice":
    case "ask":
    case "deny": {
      const { decision, ruleId } = outcome;
      const reason = RULE_TABLE[ruleId]?.category ?? "Repository context advisory.";
      return { decision, ruleId, reason };
    }
    default:
      return {
        decision: "deny",
        ruleId: "hook-error",
        reason: "The hook could not evaluate the tool call.",
      };
  }
}

export function recordDecision(
  agent: AgentKind,
  event: "pre-bash" | "pre-edit",
  input: NormalizedHookInput | undefined,
  repoRoot: string | undefined,
  outcome: HookOutcome | undefined,
  full: boolean,
): void {
  appendRecord(() => {
    const command = input?.command ?? null;
    const paths =
      input?.editTargets.map((target) => editKey(input.cwd, repoRoot, target.path)) ?? [];
    const target = command ?? (paths.length > 1 ? JSON.stringify(paths) : paths[0]);
    return {
      agent,
      event,
      ...decisionDetails(outcome),
      repoHash: repoRoot === undefined ? null : repositoryDigest(repoRoot),
      targetHash: target === undefined ? null : sha256(target),
      ...(full && command !== null
        ? {
            command: Array.from(command.slice(0, MAX_COMMAND_CHARS * 2))
              .slice(0, MAX_COMMAND_CHARS)
              .join(""),
          }
        : {}),
    };
  });
}

function appendRecord(record: () => object): void {
  try {
    const now = Date.now();
    const dir = stateDirectory();
    const { fd, size, created } = openDecisionLog(path.join(dir, decisionLogName(now)), true);
    try {
      if (created) {
        try {
          pruneLogs(dir, now);
        } catch {
          // fail-open: Log cleanup must not prevent the append.
        }
      }
      if (size >= MAX_LOG_BYTES) return;
      const line = Buffer.from(
        `${JSON.stringify({ time: new Date(now).toISOString(), ...record() })}\n`,
      );
      if (size + line.length <= MAX_LOG_BYTES) writeSync(fd, line);
    } finally {
      closeSync(fd);
    }
  } catch {
    // fail-open: A local log write must not affect the hook result.
  }
}

export type ReviewLogResult = "clean" | "finding" | "unavailable";

export function recordReview(
  agent: AgentKind,
  root: string,
  result: ReviewLogResult,
  decision: "allow" | "allow-with-notice" | "block",
): void {
  if (hookLogMode() === "0") return;
  appendRecord(() => ({
    agent,
    event: "stop",
    decision,
    ruleId: "independent-review",
    reviewResult: result,
    reason: {
      clean: "Independent review returned no findings.",
      finding: "Independent review reported a contract violation.",
      unavailable: "Independent review could not reach a verdict.",
    }[result],
    repoHash: repositoryDigest(root),
    targetHash: null,
  }));
}

/** One row each time Stop reports changed watched files (`hooks.watchFiles`). */
export function recordWatched(agent: AgentKind, root: string): void {
  if (hookLogMode() === "0") return;
  appendRecord(() => ({
    agent,
    event: "stop",
    decision: "allow-with-notice",
    ruleId: "watched-files",
    reason: "The change edits tests, test data or check configuration.",
    repoHash: repositoryDigest(root),
    targetHash: null,
  }));
}
