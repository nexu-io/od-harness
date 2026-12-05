// Baseline moves: a file or directory whose baseline entries follow it to a new path
// (`od-harness baseline move`). `od-harness ratchet` accepts entries under a new path only when git
// sees the rename (`movesSince` in git.ts); no declaration of a move counts.
import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { errorCode } from "./fs-errors.ts";
import { UsageError } from "./git.ts";

/**
 * Whether `file` (relative to `cwd`, forward slashes) exists spelled exactly so. Unlike
 * existsSync it tells `old.ts` from `Old.ts` on file systems that ignore case (macOS, Windows),
 * so a case-only rename does not look like a copy.
 */
export function existsExactly(cwd: string, file: string): boolean {
  let dir = cwd;
  for (const part of file.split("/")) {
    // A parent that is missing, not a directory or a symbolic link in a loop holds no such file;
    // other errors (a directory that cannot be read) fail the command rather than make the old
    // path look gone.
    if (!isDirectory(dir)) return false;
    if (!readdirSync(dir).includes(part)) return false;
    dir = path.join(dir, part);
  }
  return true;
}

function isDirectory(dir: string): boolean {
  try {
    return statSync(dir, { throwIfNoEntry: false })?.isDirectory() ?? false;
  } catch (error) {
    if (errorCode(error) === "ELOOP") return false;
    throw error;
  }
}

export interface Move {
  from: string;
  to: string;
}

/**
 * A path argument as a key of the baselines: relative to the directory od-harness runs in, with
 * forward slashes, without `./` or a trailing slash. Rejects absolute paths and paths that leave
 * that directory.
 */
export function normalizeRepoPath(input: string, what: string): string {
  if (input.trim() === "") throw new UsageError(`${what} is empty`);
  if (path.posix.isAbsolute(input) || path.win32.isAbsolute(input)) {
    throw new UsageError(
      `${what} "${input}" must be relative to the directory od-harness runs in (the repository root), like the keys of the baselines`,
    );
  }
  const normal = path.posix.normalize(input).replace(/\/+$/, "");
  if (normal === "." || normal === ".." || normal.startsWith("../")) {
    throw new UsageError(
      `${what} "${input}" must name a path inside the directory od-harness runs in`,
    );
  }
  return normal;
}

/** Where `file` lands when `move` is applied, or null when the move does not cover it. */
export function movedPath(move: Move, file: string): string | null {
  if (file === move.from) return move.to;
  if (file.startsWith(`${move.from}/`)) return `${move.to}${file.slice(move.from.length)}`;
  return null;
}
