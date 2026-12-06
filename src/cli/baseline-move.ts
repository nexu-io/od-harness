// Move lint suppression entries only when Git recognizes the rename against the base.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { errorCode } from "./fs-errors.ts";
import { MOVE_SIMILARITY, UsageError, movesSince, resolveRef } from "./git.ts";
import { type Move, existsExactly, movedPath, normalizeRepoPath } from "./moves.ts";
import {
  SUPPRESSIONS,
  type Suppressions,
  formatSuppressions,
  parseSuppressions,
  totals,
} from "./suppressions.ts";

const MOVE_DOCS = "https://github.com/nexu-io/od-harness/blob/main/docs/baseline-move.md";

export interface BaselineMoveOptions {
  cwd: string;
  from: string;
  to: string;
  suppressions?: string;
  /**
   * The commit the move is checked against; default HEAD (the move is staged, not committed). A
   * pre-check only: `ratchet` decides against the PR base.
   */
  base?: string;
}

export interface BaselineMoveResult {
  ok: boolean;
  errors: string[];
  notes: string[];
  summary?: string;
}

function sameTotals(a: Map<string, number>, b: Map<string, number>): boolean {
  return a.size === b.size && [...a].every(([key, value]) => b.get(key) === value);
}

function list(items: string[]): string {
  return `${items.slice(0, 10).join(", ")}${items.length > 10 ? `, … (${items.length} in all)` : ""}`;
}

export function runBaselineMove(options: BaselineMoveOptions): BaselineMoveResult {
  const { cwd } = options;
  const move: Move = {
    from: normalizeRepoPath(options.from, "<from>"),
    to: normalizeRepoPath(options.to, "<to>"),
  };
  if (move.from === move.to) throw new UsageError("<from> and <to> are the same path");
  if (move.to.startsWith(`${move.from}/`) || move.from.startsWith(`${move.to}/`)) {
    throw new UsageError("<to> may not be inside <from>, nor <from> inside <to>");
  }
  const suppressions = options.suppressions ?? SUPPRESSIONS;
  const abs = path.join(cwd, suppressions);
  let content: string;
  try {
    content = readFileSync(abs, "utf8");
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
    return {
      ok: true,
      errors: [],
      notes: [],
      summary: `${JSON.stringify(suppressions)} is absent. Nothing to move. Size follows Git renames automatically.`,
    };
  }
  const data = parseSuppressions(content, suppressions);
  const renamed = new Map<string, string>();
  for (const key of Object.keys(data)) {
    const to = movedPath(move, key);
    if (to !== null) renamed.set(key, to);
  }
  if (renamed.size === 0) {
    return {
      ok: true,
      errors: [],
      notes: [],
      summary: `No entries in ${JSON.stringify(suppressions)} under ${JSON.stringify(move.from)}. Check the spelling of <from> against the baseline keys.`,
    };
  }

  const base = options.base ?? "HEAD";
  const commit = resolveRef(cwd, base);
  const stillThere = new Set<string>();
  const missing = new Set<string>();
  const taken: string[] = [];
  const pairs = new Map<string, string>();
  for (const [from, to] of renamed) {
    const oldExists = existsExactly(cwd, from);
    const newExists = existsExactly(cwd, to);
    if (oldExists) stillThere.add(from);
    if (!newExists) missing.add(to);
    if (Object.hasOwn(data, to) && !renamed.has(to)) taken.push(`${suppressions}: ${to}`);
    if (!oldExists && newExists) pairs.set(from, to);
  }
  // The renames `ratchet` follows: git pairs each new file with its old one over the whole change.
  // An unrelated file, or a file git pairs with another old file, is not this move.
  const renames = movesSince(cwd, commit);
  const unrelated = [...pairs]
    .filter(([from, to]) => renames.get(to) !== from)
    .map(([from, to]) => {
      const other = renames.get(to);
      return `${from} → ${to}${other === undefined ? "" : ` (git pairs it with ${other})`}`;
    });
  const errors: string[] = [];
  if (stillThere.size > 0) {
    errors.push(
      `${list([...stillThere])} still exist${stillThere.size === 1 ? "s" : ""}. A baseline move follows files that were moved; debt never moves to a file while the old one stays. Fix: move the files first (\`git mv ${move.from} ${move.to}\`), then run this command again.`,
    );
  }
  if (missing.size > 0) {
    errors.push(
      `${list([...missing])} ${missing.size === 1 ? "does" : "do"} not exist. <to> is the new path of <from> (not its new parent directory). Fix: move the files first (\`git mv ${move.from} ${move.to}\`), or correct <to>.`,
    );
  }
  if (taken.length > 0) {
    errors.push(
      `already in the baseline: ${list(taken)}. A move never merges debt into a file that has its own entries. Fix: move to a path without baseline entries, or fix the debt of one of the two files first.`,
    );
  }
  if (unrelated.length > 0) {
    errors.push(
      `git does not see ${unrelated.length === 1 ? "this new file as a rename of its old one" : "these new files as renames of their old ones"} (\`git diff -M${MOVE_SIMILARITY}% -l0 ${base}\`, at least ${MOVE_SIMILARITY}% similarity): ${list(unrelated)}. Entries only move with files that were moved, and \`ratchet\` accepts them only under the same condition. Fix: stage the move (\`git mv <old> <new>\`, or \`git add\` both paths) and run this command before committing it; for a move committed already, pass \`--base <the commit before it>\`. A new file whose content does not correspond to the old one is not a move: the old debt is gone with the old file, so prune its entries (\`oxlint --prune-suppressions\`) and fix the violations in the new file, or split it.`,
    );
  }
  if (errors.length > 0) return { ok: false, errors: [...errors, `See ${MOVE_DOCS}`], notes: [] };

  const next: Suppressions = Object.fromEntries(
    Object.entries(data).map(([key, rules]) => [renamed.get(key) ?? key, rules]),
  );
  if (!sameTotals(totals(data), totals(next))) {
    throw new Error(`${suppressions}: totals changed while moving entries (bug in od-harness)`);
  }
  const moved = [...renamed].map(([from, to]) => {
    const rules = Object.entries(data[from] ?? {}).map(([rule, { count }]) => `${rule} ${count}`);
    return `${from} → ${to} (${rules.join(", ")})`;
  });
  writeFileSync(abs, formatSuppressions(next));
  return {
    ok: true,
    errors: [],
    notes: [
      `${suppressions}: moved ${renamed.size} ${renamed.size === 1 ? "entry" : "entries"}, totals unchanged: ${list(moved)}`,
      `Commit ${suppressions} with the moved files. Ratchet verifies the renames against the PR base.`,
    ],
  };
}
