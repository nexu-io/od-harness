// od-harness baseline move <from> <to>: after files were moved and the move was staged (git mv),
// move their baseline entries to the new paths. Every new file must be a rename git sees of its
// old one, as `ratchet` requires (`git diff -M30% -l0`); every baseline kind keeps its totals.
// Nothing is recorded besides the baselines: `ratchet` follows the renames git sees, nothing else.
//
// A baseline kind is one LoadedBaseline below. Adding one (for example stylelint counts) means
// adding a loader to BASELINES; the command and the totals check stay the same.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { MOVE_SIMILARITY, UsageError, movesSince, resolveRef } from "./git.ts";
import { type Move, existsExactly, movedPath, normalizeRepoPath } from "./moves.ts";
import { SIZE_BASELINE, formatSizeBaseline, readSizeBaseline } from "./size.ts";
import {
  SUPPRESSIONS,
  type Suppressions,
  formatSuppressions,
  parseSuppressions,
  totals,
} from "./suppressions.ts";

import { commandDocs, gateReport, type Outcome } from "./reporter.ts";

const MOVE_DOCS = commandDocs("baseline move");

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

interface LoadedBaseline {
  /** The baseline file, relative to the working directory. */
  file: string;
  /** The file paths it has entries for. */
  keys: string[];
  /** What the entry for `key` holds, for messages. */
  describe(key: string): string;
  /** Totals a move must leave unchanged. */
  totals(): Map<string, number>;
  /** The baseline with `renamed` keys (old → new) moved: its new text and totals. */
  rewrite(renamed: Map<string, string>): { text: string; totals: Map<string, number> };
}

function renameKeys<T>(
  entries: Record<string, T>,
  renamed: Map<string, string>,
): Record<string, T> {
  return Object.fromEntries(
    Object.entries(entries).map(([key, v]) => [renamed.get(key) ?? key, v]),
  );
}

function loadSuppressions(cwd: string, file: string): LoadedBaseline | null {
  const abs = path.join(cwd, file);
  if (!existsSync(abs)) return null;
  const data = parseSuppressions(readFileSync(abs, "utf8"), file);
  return {
    file,
    keys: Object.keys(data),
    describe: (key) =>
      Object.entries(data[key] ?? {})
        .map(([rule, { count }]) => `${rule} ${count}`)
        .join(", "),
    totals: () => totals(data),
    rewrite(renamed) {
      const next: Suppressions = renameKeys(data, renamed);
      return { text: formatSuppressions(next), totals: totals(next) };
    },
  };
}

/** The size baseline's one total: the lines of every frozen file. */
function lineTotal(files: Record<string, number>): Map<string, number> {
  return new Map([["lines", Object.values(files).reduce((sum, n) => sum + n, 0)]]);
}

function loadSizeBaseline(cwd: string): LoadedBaseline | null {
  const abs = path.join(cwd, SIZE_BASELINE);
  if (!existsSync(abs)) return null;
  const data = readSizeBaseline(readFileSync(abs, "utf8"), SIZE_BASELINE);
  return {
    file: SIZE_BASELINE,
    keys: Object.keys(data.files),
    describe: (key) => `${data.files[key] ?? 0} lines`,
    totals: () => lineTotal(data.files),
    rewrite(renamed) {
      const files = renameKeys(data.files, renamed);
      return { text: formatSizeBaseline({ files }), totals: lineTotal(files) };
    },
  };
}

const BASELINES: ((cwd: string, suppressions: string) => LoadedBaseline | null)[] = [
  (cwd, suppressions) => loadSuppressions(cwd, suppressions),
  (cwd) => loadSizeBaseline(cwd),
];

function sameTotals(a: Map<string, number>, b: Map<string, number>): boolean {
  return a.size === b.size && [...a].every(([key, value]) => b.get(key) === value);
}

function list(items: string[]): string {
  return `${items.slice(0, 10).join(", ")}${items.length > 10 ? `, … (${items.length} in all)` : ""}`;
}

export type BaselineMoveResult = Outcome;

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
  const baselines = BASELINES.map((load) => load(cwd, suppressions)).filter((b) => b !== null);
  if (baselines.length === 0) {
    throw new UsageError(
      `no baseline here: neither ${suppressions} nor ${SIZE_BASELINE} exists. Run od-harness from the directory that holds them (the repository root).`,
    );
  }

  const exists = (file: string): boolean => existsExactly(cwd, file);
  const plans = baselines.map((baseline) => {
    const renamed = new Map<string, string>();
    for (const key of baseline.keys) {
      const to = movedPath(move, key);
      if (to !== null) renamed.set(key, to);
    }
    return { baseline, renamed };
  });
  const files = baselines.map((b) => b.file).join(" and ");
  const { add, errors, findings } = gateReport("baseline move");
  if (plans.every((plan) => plan.renamed.size === 0)) {
    add(
      "missing-entry",
      move.from,
      `${files} ${baselines.length > 1 ? "have" : "has"} no entry under ${move.from}, so there is nothing to move. Check <from>: it is the old path, relative to the repository root, exactly as the baseline keys spell it. See ${MOVE_DOCS}`,
      "Pass the old repository-relative path exactly as it appears in the baseline.",
    );
    return { ok: false, notes: [], errors, findings };
  }

  const base = options.base ?? "HEAD";
  const commit = resolveRef(cwd, base);
  const stillThere = new Set<string>();
  const missing = new Set<string>();
  const taken: { file: string; baseline: string }[] = [];
  const pairs = new Map<string, string>();
  for (const { baseline, renamed } of plans) {
    for (const [from, to] of renamed) {
      if (exists(from)) stillThere.add(from);
      if (!exists(to)) missing.add(to);
      if (baseline.keys.includes(to) && !renamed.has(to))
        taken.push({ file: to, baseline: baseline.file });
      if (!exists(from) && exists(to)) pairs.set(from, to);
    }
  }
  // The renames `ratchet` follows: git pairs each new file with its old one over the whole change.
  // An unrelated file, or a file git pairs with another old file, is not this move.
  const renames = movesSince(cwd, commit);
  const unrelated = [...pairs]
    .filter(([from, to]) => renames.get(to) !== from)
    .map(([from, to]) => {
      const other = renames.get(to);
      return {
        file: to,
        pair: `${from} → ${to}${other === undefined ? "" : ` (git pairs it with ${other})`}`,
      };
    });
  if (stillThere.size > 0) {
    add(
      "source-exists",
      [...stillThere].map((file) => ({ file, message: "The old file still exists." })),
      `${list([...stillThere])} still exist${stillThere.size === 1 ? "s" : ""}. A baseline move follows files that were moved; debt never moves to a file while the old one stays. Fix: move the files first (\`git mv ${move.from} ${move.to}\`), then run this command again.`,
    );
  }
  if (missing.size > 0) {
    add(
      "destination-missing",
      [...missing].map((file) => ({ file, message: "The new file does not exist." })),
      `${list([...missing])} ${missing.size === 1 ? "does" : "do"} not exist. <to> is the new path of <from> (not its new parent directory). Fix: move the files first (\`git mv ${move.from} ${move.to}\`), or correct <to>.`,
    );
  }
  if (taken.length > 0) {
    add(
      "destination-has-entry",
      taken.map(({ file, baseline }) => ({
        file,
        message: `The destination already has an entry in ${baseline}.`,
      })),
      `already in the baseline: ${list(taken.map(({ file, baseline }) => `${baseline}: ${file}`))}. A move never merges debt into a file that has its own entries. Fix: move to a path without baseline entries, or fix the debt of one of the two files first.`,
    );
  }
  if (unrelated.length > 0) {
    add(
      "rename-not-detected",
      unrelated.map(({ file, pair }) => ({
        file,
        message: `Git does not detect the rename ${pair}.`,
      })),
      `git does not see ${unrelated.length === 1 ? "this new file as a rename of its old one" : "these new files as renames of their old ones"} (\`git diff -M${MOVE_SIMILARITY}% -l0 ${base}\`, at least ${MOVE_SIMILARITY}% similarity): ${list(unrelated.map(({ pair }) => pair))}. Entries only move with files that were moved, and \`ratchet\` accepts them only under the same condition. Fix: stage the move (\`git mv <old> <new>\`, or \`git add\` both paths) and run this command before committing it; for a move committed already, pass \`--base <the commit before it>\`. A new file whose content does not correspond to the old one is not a move: the old debt is gone with the old file, so prune its entries (\`oxlint --prune-suppressions\`, \`od-harness size --update\`) and fix the violations in the new file, or split it.`,
    );
  }
  if (errors.length > 0)
    return { ok: false, errors: [...errors, `See ${MOVE_DOCS}`], notes: [], findings };

  const notes: string[] = [];
  const writes: [string, string][] = [];
  for (const { baseline, renamed } of plans) {
    if (renamed.size === 0) continue;
    const { text, totals: after } = baseline.rewrite(renamed);
    if (!sameTotals(baseline.totals(), after)) {
      throw new Error(`${baseline.file}: totals changed while moving entries (bug in od-harness)`);
    }
    writes.push([baseline.file, text]);
    const moved = [...renamed].map(([from, to]) => `${from} → ${to} (${baseline.describe(from)})`);
    notes.push(
      `${baseline.file}: moved ${renamed.size} ${renamed.size === 1 ? "entry" : "entries"}, totals unchanged: ${list(moved)}`,
    );
  }
  for (const [file, text] of writes) writeFileSync(path.join(cwd, file), text);
  notes.push(
    `commit the baselines with the moved files, in one change; \`od-harness ratchet\` accepts the moved entries while git sees the renames against the PR base (\`git diff -M${MOVE_SIMILARITY}% -l0 <base>\`).`,
  );
  return { ok: true, errors: [], notes, findings };
}
