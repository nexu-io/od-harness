import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readlinkSync,
  readSync,
  type Stats,
} from "node:fs";
import path from "node:path";
import { eligibleReviewFile } from "./review-diff.ts";
import { type HookIO, missing } from "./io.ts";

export interface FileStamp {
  readonly size: number;
  readonly mtime: number;
  readonly hash: string;
}

/** `lstat` is the caller's `lstatSync(file)` result when it already has one (never `statSync`). */
export function stamp(io: HookIO, file: string, lstat?: Stats): FileStamp | null {
  io.remaining();
  try {
    const stat = lstat ?? lstatSync(file);
    const hash = createHash("sha256").update(String(stat.mode)).update("\0");
    if (stat.isSymbolicLink()) hash.update(readlinkSync(file));
    if (stat.isFile()) {
      const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        if (!fstatSync(fd).isFile()) throw new Error("Hook fingerprint path changed while reading");
        const buffer = Buffer.allocUnsafe(Math.min(65_536, Math.max(1, stat.size)));
        for (;;) {
          io.remaining();
          const bytes = readSync(fd, buffer);
          if (bytes === 0) break;
          hash.update(buffer.subarray(0, bytes));
        }
      } finally {
        closeSync(fd);
      }
    }
    return { size: stat.size, mtime: stat.mtimeMs, hash: hash.digest("hex") };
  } catch (error) {
    if (!missing(error)) throw error;
    return null;
  }
}

function filesFingerprint(io: HookIO, root: string, files: readonly string[]): string {
  return JSON.stringify(
    files.map((file) => [file, stamp(io, path.join(root, file))?.hash ?? null]),
  );
}

export interface ShellReviewSnapshot {
  head: string | null;
  files: Record<string, string>;
}

/** `git status` of the worktree, read once per hook call and shared by both snapshots. */
export function worktreeStatus(io: HookIO, root: string): string {
  return (
    io.git(root, ["status", "--porcelain=v2", "-z", "--untracked-files=all", "--no-renames"]) ?? ""
  );
}

/** Untracked, not ignored files of a `worktreeStatus`: what `ls-files --others --exclude-standard` lists. */
export function untrackedFiles(status: string): string[] {
  return status
    .split("\0")
    .filter((record) => record.startsWith("? "))
    .map((record) => record.slice(2));
}

export function worktreeSnapshot(
  io: HookIO,
  root: string,
  review = false,
  status: string = worktreeStatus(io, root),
): {
  worktree: string;
  reviewSnapshot?: ShellReviewSnapshot;
} {
  const head = io.git(root, ["rev-parse", "--verify", "HEAD"], 128);
  const records: [string, string][] = [];
  const dirty: [string, string | null][] = [];
  for (const record of status.split("\0")) {
    const file = record.startsWith("? ")
      ? record.slice(2)
      : /^(?:1 (?:\S+ ){7}|u (?:\S+ ){9})(.+)$/s.exec(record)?.[1];
    if (!file) continue;
    const hash = stamp(io, path.join(root, file))?.hash ?? null;
    dirty.push([file, hash]);
    if (review && eligibleReviewFile(file)) records.push([file, JSON.stringify([record, hash])]);
  }
  const worktree = createHash("sha256")
    .update(head ?? "")
    .update(status)
    .update(JSON.stringify(dirty))
    .digest("hex");
  return review
    ? {
        worktree,
        reviewSnapshot: { head: head?.trim() ?? null, files: Object.fromEntries(records) },
      }
    : { worktree };
}

export function shellReviewPaths(
  io: HookIO,
  root: string,
  before?: ShellReviewSnapshot,
  after?: ShellReviewSnapshot,
): string[] | undefined {
  if (!before || !after) return undefined;
  const paths = new Set([...Object.keys(before.files), ...Object.keys(after.files)]);
  const changed = [...paths].filter((file) => before.files[file] !== after.files[file]);
  if (before.head !== after.head) {
    if (!before.head || !after.head) return undefined;
    const commits = io.git(
      root,
      ["diff", "--no-renames", "--name-only", "-z", before.head, after.head, "--"],
      128,
    );
    if (commits === null) return undefined;
    changed.push(...commits.split("\0").filter(eligibleReviewFile));
  }
  return changed;
}

export function changesFingerprint(io: HookIO, root: string, commit: string): string | null {
  const diffArgs = ["diff", "--no-ext-diff", "--no-textconv", "--binary", "--no-color"];
  const diff = io.git(root, [...diffArgs, commit, "--"]);
  const index = io.git(root, [...diffArgs, "--cached", commit, "--"]);
  const untracked = (io.git(root, ["ls-files", "-z", "--others", "--exclude-standard"]) ?? "")
    .split("\0")
    .filter(Boolean);
  if (!diff && !index && untracked.length === 0) return null;
  return createHash("sha256")
    .update(JSON.stringify([commit, diff, index]))
    .update(filesFingerprint(io, root, untracked))
    .digest("hex");
}
