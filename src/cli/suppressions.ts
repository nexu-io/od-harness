// oxlint-suppressions.json, Oxlint's bulk suppressions file: file path → rule → {count}.
import { UsageError } from "./git.ts";

export const SUPPRESSIONS = "oxlint-suppressions.json";

export type Suppressions = Record<string, Record<string, { count: number }>>;

export function parseSuppressions(text: string, origin: string): Suppressions {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new UsageError(`${origin} is not valid JSON: ${String(error)}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new UsageError(`${origin} must map file paths to {"rule": {"count": n}}`);
  }
  for (const [file, rules] of Object.entries(parsed)) {
    for (const [rule, entry] of Object.entries((rules ?? {}) as Record<string, unknown>)) {
      const count = (entry as { count?: unknown } | null)?.count;
      if (!Number.isInteger(count) || (count as number) < 0) {
        throw new UsageError(`${origin}: ${file} → ${rule} needs a non-negative integer "count"`);
      }
    }
  }
  return parsed as Suppressions;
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
      .sort(byKey)
      .map(([file, rules]) => [file, Object.fromEntries(Object.entries(rules).sort(byKey))]),
  );
  return JSON.stringify(sorted, null, 2);
}
