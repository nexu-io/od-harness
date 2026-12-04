// Baseline moves: a file or directory whose baseline entries follow it to a new path.
// `od-harness baseline move` records each move in .harness/moves.json, which the owner reviews;
// `od-harness ratchet` accepts entries under a new path when git sees the rename or this file
// declares the move in the same change.
import { readdirSync } from "node:fs";
import path from "node:path";
import { UsageError } from "./git.ts";

export const MOVES_FILE = ".harness/moves.json";

/**
 * Whether `file` (relative to `cwd`, forward slashes) exists spelled exactly so. Unlike
 * existsSync it tells `old.ts` from `Old.ts` on file systems that ignore case (macOS, Windows),
 * so a case-only rename does not look like a copy.
 */
export function existsExactly(cwd: string, file: string): boolean {
  let dir = cwd;
  for (const part of file.split("/")) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return false;
    }
    if (!names.includes(part)) return false;
    dir = path.join(dir, part);
  }
  return true;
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

/** The path `file` had before `move`, or null when the move does not produce it. */
export function originalPath(move: Move, file: string): string | null {
  return movedPath({ from: move.to, to: move.from }, file);
}

export function parseMoves(text: string | null, origin: string): Move[] {
  if (text === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new UsageError(`${origin} is not valid JSON: ${String(error)}`);
  }
  const moves = (parsed as { moves?: unknown } | null)?.moves;
  if (
    !Array.isArray(moves) ||
    !moves.every(
      (m) =>
        typeof m === "object" &&
        m !== null &&
        typeof (m as Move).from === "string" &&
        typeof (m as Move).to === "string",
    )
  ) {
    throw new UsageError(
      `${origin} must look like {"moves": [{"from": "old/path", "to": "new/path"}]}`,
    );
  }
  return (moves as Move[]).map((m) => ({
    from: normalizeRepoPath(m.from, `${origin}: "from"`),
    to: normalizeRepoPath(m.to, `${origin}: "to"`),
  }));
}

export function formatMoves(moves: Move[]): string {
  return `${JSON.stringify({ moves }, null, 2)}\n`;
}

export function sameMove(a: Move, b: Move): boolean {
  return a.from === b.from && a.to === b.to;
}
