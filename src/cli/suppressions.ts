// oxlint-suppressions.json, Oxlint's bulk suppressions file: file path → rule → {count}.
import { EnvironmentError } from "./git.ts";

export const SUPPRESSIONS = "oxlint-suppressions.json";

export type Suppressions = Record<string, Record<string, { count: number }>>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The file's entries: every file maps to an object of rules, every rule to a non-negative integer
 * count. In the working tree's file (`at: "working tree"`) anything else is an error. The base's
 * file (`at: "base"`) is read leniently, so that a change can still repair it: a file that maps to
 * something other than an object has no entries there, which never loosens the comparison.
 */
export function parseSuppressions(
  text: string,
  origin: string,
  at: "working tree" | "base" = "working tree",
): Suppressions {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new EnvironmentError(`${origin} is not valid JSON: ${String(error)}`);
  }
  if (!isRecord(parsed)) {
    throw new EnvironmentError(`${origin} must map file paths to {"rule": {"count": n}}`);
  }
  const out: Suppressions = {};
  for (const [file, rules] of Object.entries(parsed)) {
    if (!isRecord(rules)) {
      if (at === "base") continue;
      throw new EnvironmentError(
        `${origin}: "${file}" must map rule names to {"count": n}, not ${JSON.stringify(rules)}. Fix: run \`oxlint --prune-suppressions\` or restore the file from the base.`,
      );
    }
    const entries: Record<string, { count: number }> = {};
    for (const [rule, entry] of Object.entries(rules)) {
      const count = isRecord(entry) ? entry.count : undefined;
      if (!Number.isInteger(count) || (count as number) < 0) {
        throw new EnvironmentError(
          `${origin}: ${file} → ${rule} needs a non-negative integer "count"`,
        );
      }
      entries[rule] = { count: count as number };
    }
    out[file] = entries;
  }
  return out;
}

/** Count per rule, summed over all files. */
export function totals(suppressions: Suppressions): Map<string, number> {
  const out = new Map<string, number>();
  for (const rules of Object.values(suppressions)) {
    for (const [rule, { count }] of Object.entries(rules))
      out.set(rule, (out.get(rule) ?? 0) + count);
  }
  return out;
}

const byKey = <T>([a]: [string, T], [b]: [string, T]): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The file as Oxlint writes it (files and rules sorted, two-space indent, no final newline), so
 * that `oxlint --prune-suppressions` leaves a rewritten file unchanged.
 */
export function formatSuppressions(suppressions: Suppressions): string {
  const sorted = Object.fromEntries(
    Object.entries(suppressions)
      .toSorted(byKey)
      .map(([file, rules]) => [file, Object.fromEntries(Object.entries(rules).toSorted(byKey))]),
  );
  return JSON.stringify(sorted, null, 2);
}
