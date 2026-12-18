import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { hookEnv } from "../../cli/child-env.ts";
import { repositoryRoot } from "../../cli/git.ts";
import type { Repository } from "./repository.ts";
import type { AgentKind } from "../types.ts";
import type { FileStamp, ShellReviewSnapshot } from "./fingerprints.ts";
import { missing, readOptional, type HookIO } from "./io.ts";

export interface Snapshot {
  readonly projectRoot?: string;
  readonly created?: number;
  readonly targets?: Record<string, string | null>;
  completed?: boolean;
  readonly root: string;
  readonly worktree: string;
  readonly reviewSnapshot?: ShellReviewSnapshot;
  readonly files: Record<string, FileStamp>;
  readonly refresh?: { mode: number; contents: string };
}

export interface RepositoryState {
  readonly projectRoot: string;
  dirty: boolean;
  lostSnapshot?: boolean;
  reviewPaths?: string[];
  revision?: number;
  notifiedDirectories: string[];
  protectedChanges: Record<string, FileStamp | null>;
  protectionBlocked: boolean;
  checked?: { fingerprint: string | null; status: 0 | 1 | 2; notice: string };
  /** Stop checks this session ran or reused a receipt for (read by `od-harness doctor`). */
  stopChecks?: number;
  /** Hash of the watched files last reported (`hooks.watchFiles`). */
  watched?: string;
  history?: string[];
}

export interface ReviewReservation {
  root: string;
  fingerprint: string;
  owner?: { id: string; pid: number; expiresAt: number };
  notice?: string;
}

interface StopProgress {
  blocks: number;
  round?: string;
  review?: ReviewReservation;
}

/** All Stop findings share one budget. Advisory sessions never spend a block. */
export function takeStopBlock(progress: StopProgress | undefined, repo: Repository): boolean {
  if (!progress || repo.config.mode === "advisory" || progress.blocks >= 2) return false;
  progress.blocks++;
  return true;
}

export interface SessionState {
  version: 1;
  repositories: Record<string, RepositoryState>;
  pending: Record<string, Snapshot[]>;
  stopProgress: Record<string, StopProgress>;
  sequence?: number;
  pendingNotice?: string;
  injectedNotice?: string;
  warnedAgyStop?: boolean;
}

export function repoState(state: SessionState, root: string, projectRoot: string): RepositoryState {
  return (state.repositories[root] ??= {
    projectRoot,
    dirty: false,
    notifiedDirectories: [],
    protectedChanges: {},
    protectionBlocked: false,
  });
}

export class UnsafeTempDirectoryError extends Error {
  constructor(options?: ErrorOptions) {
    super("Set TMPDIR to a directory you own or one protected by the sticky bit.", options);
  }
}

function checkedTempDirectory(dir: string, uid: number): string {
  let parent: string;
  let stat: Stats;
  try {
    parent = realpathSync.native(dir);
    stat = lstatSync(parent);
  } catch (cause) {
    throw new UnsafeTempDirectoryError({ cause });
  }
  if (!stat.isDirectory() || (stat.uid !== uid && (stat.mode & 0o1000) === 0)) {
    throw new UnsafeTempDirectoryError();
  }
  return parent;
}

export function stateDirectory(create = true, temp: string = tmpdir()): string {
  const uid = process.getuid?.();
  const parent = uid === undefined ? temp : checkedTempDirectory(temp, uid);
  const dir = path.join(parent, uid === undefined ? "od-harness" : `od-harness-${uid}`);
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (
    !stat.isDirectory() ||
    (uid !== undefined && (stat.uid !== uid || (stat.mode & 0o077) !== 0))
  ) {
    throw new Error("Hook state directory must be owned by the current user and private");
  }
  return dir;
}

/**
 * Temporary directories that Claude Code gives sandboxed shell commands instead of the host's
 * TMPDIR (`/tmp/claude-<uid>`, or `CLAUDE_CODE_TMPDIR`). A verify run inside the sandbox stores
 * its receipt there, while hooks run on the host.
 */
export function sandboxTempDirectories(): string[] {
  const uid = process.getuid?.();
  if (uid === undefined) return [];
  const configured = hookEnv().claudeCodeTmpdir;
  const candidates = [path.join("/tmp", `claude-${uid}`)];
  if (configured && path.isAbsolute(configured)) {
    candidates.push(configured, path.join(configured, `claude-${uid}`));
  }
  // Only a directory of the current user that nobody else can write: its entries cannot be
  // replaced by another user between the checks and the read.
  return [...new Set(candidates)].filter((dir) => {
    try {
      const stat = lstatSync(realpathSync.native(dir));
      return stat.isDirectory() && stat.uid === uid && (stat.mode & 0o022) === 0;
    } catch {
      // fail-open: a missing sandbox directory holds no receipt.
      return false;
    }
  });
}

function stateFile(agent: AgentKind, session: string): string {
  const key = createHash("sha256").update(session).digest("hex");
  return path.join(stateDirectory(), `${agent}-${key}.json`);
}

function stopMarker(dir: string, root: string): string {
  // A standalone verify has a worktree but no agent session identifier.
  const key = createHash("sha256").update(root).digest("hex");
  return path.join(dir, `stop-${key}.unverified`);
}

export function setStopUnverified(root: string, unverified: boolean): void {
  const file = stopMarker(stateDirectory(false), root);
  if (unverified) closeSync(openSync(file, "a", 0o600));
  else rmSync(file, { force: true });
}

export function hasUnverifiedStop(cwd: string): boolean {
  try {
    const dir = stateDirectory(false);
    const root = realpathSync.native(repositoryRoot(cwd));
    return existsSync(stopMarker(dir, root));
  } catch {
    // fail-open: Optional hook state cannot affect the verify result.
    return false;
  }
}

function load(file: string): SessionState {
  const text = readOptional(file);
  if (text === undefined) return { version: 1, repositories: {}, pending: {}, stopProgress: {} };
  let state: SessionState;
  try {
    state = JSON.parse(text) as SessionState;
  } catch {
    throw new Error("Hook session state is invalid JSON");
  }
  if (state?.version !== 1 || !state.repositories || !state.pending) {
    throw new Error("Hook session state has an unsupported format");
  }
  state.stopProgress ??= {};
  return state;
}

function staleLock(file: string, mtime: number): boolean {
  const pid = Number(readOptional(file));
  if (Number.isSafeInteger(pid) && pid > 0) {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ESRCH") return true;
    }
  }
  return Date.now() - mtime > 5_000;
}

async function lockFile(file: string, io: HookIO): Promise<void> {
  for (;;) {
    const remaining = io.remaining();
    try {
      const fd = openSync(file, "wx", 0o600);
      try {
        writeFileSync(fd, String(process.pid));
      } catch (error) {
        unlinkSync(file);
        throw error;
      } finally {
        closeSync(fd);
      }
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    try {
      const seen = lstatSync(file);
      if (staleLock(file, seen.mtimeMs)) {
        const current = lstatSync(file);
        if (current.ino === seen.ino && current.mtimeMs === seen.mtimeMs) unlinkSync(file);
        continue;
      }
    } catch (error) {
      if (!missing(error)) throw error;
    }
    await delay(Math.min(remaining, 25));
  }
}

export async function updateState<T>(
  io: HookIO,
  agent: AgentKind,
  session: string,
  update: (state: SessionState) => T,
  onlyExisting = false,
): Promise<T | undefined> {
  const file = stateFile(agent, session);
  if (onlyExisting) {
    try {
      lstatSync(file);
    } catch (error) {
      if (missing(error)) return undefined;
      throw error;
    }
  }
  const lock = `${file}.lock`;
  await lockFile(lock, io);
  try {
    const state = load(file);
    const before = JSON.stringify(state);
    const result = update(state);
    const next = JSON.stringify(state);
    if (next !== before) {
      io.remaining();
      const temp = `${file}.${randomUUID()}.tmp`;
      try {
        writeFileSync(temp, next, { flag: "wx", mode: 0o600 });
        renameSync(temp, file);
      } catch (error) {
        try {
          unlinkSync(temp);
        } catch (cleanup) {
          if (!missing(cleanup)) throw cleanup;
        }
        throw error;
      }
    }
    return result;
  } finally {
    unlinkSync(lock);
  }
}
