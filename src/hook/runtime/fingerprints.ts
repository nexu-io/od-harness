import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readlinkSync,
  readSync,
} from "node:fs";
import path from "node:path";
import { type HookIO, missing } from "./io.ts";

export interface FileStamp {
  readonly size: number;
  readonly mtime: number;
  readonly hash: string;
}

export function stamp(io: HookIO, file: string): FileStamp | null {
  io.remaining();
  try {
    const stat = lstatSync(file);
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

export function worktreeFingerprint(io: HookIO, root: string): string {
  const head = io.git(root, ["rev-parse", "--verify", "HEAD"], 128);
  const status =
    io.git(root, ["status", "--porcelain=v2", "-z", "--untracked-files=all", "--no-renames"]) ?? "";
  const dirty = status.split("\0").flatMap((record) => {
    if (record.startsWith("? ")) return [record.slice(2)];
    const matched = /^(?:1 (?:\S+ ){7}|u (?:\S+ ){9})(.+)$/s.exec(record);
    return matched?.[1] ? [matched[1]] : [];
  });
  return createHash("sha256")
    .update(head ?? "")
    .update(status)
    .update(filesFingerprint(io, root, dirty))
    .digest("hex");
}

export function changesFingerprint(io: HookIO, root: string, base: string): string | null {
  const baseSha = io.git(
    root,
    ["rev-parse", "--verify", "--end-of-options", `${base}^{commit}`],
    128,
  );
  if (baseSha === null) throw new Error(`Stop base '${base}' could not be resolved`);
  const mergeBase = io.git(root, ["merge-base", "HEAD", baseSha.trim()], 1)?.trim();
  if (!mergeBase) throw new Error(`HEAD and '${base}' have no merge base`);
  const diffArgs = ["diff", "--no-ext-diff", "--no-textconv", "--binary", "--no-color"];
  const diff = io.git(root, [...diffArgs, mergeBase, "--"]);
  const index = io.git(root, [...diffArgs, "--cached", mergeBase, "--"]);
  const untracked = (io.git(root, ["ls-files", "-z", "--others", "--exclude-standard"]) ?? "")
    .split("\0")
    .filter(Boolean);
  if (!diff && !index && untracked.length === 0) return null;
  return createHash("sha256")
    .update(JSON.stringify([mergeBase, diff, index]))
    .update(filesFingerprint(io, root, untracked))
    .digest("hex");
}
