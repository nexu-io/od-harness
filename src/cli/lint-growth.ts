import path from "node:path";
import { ruleOf, type Diagnostic } from "../../scripts/lib/oxlint-diagnostics.ts";
import { EnvironmentError } from "./git.ts";
import { normalizeRepoPath } from "./moves.ts";

interface Count {
  file: string;
  rule: string;
  count: number;
}

interface Growth {
  file: string;
  rule: string;
  before: number;
  after: number;
  added: number;
}

function counts(report: unknown, side: string): Map<string, Count> {
  const input = report as { diagnostics?: Diagnostic[] };
  if (!Array.isArray(input?.diagnostics) || "checks" in input) {
    throw new EnvironmentError(`Expected an Oxlint JSON report for ${side}.`);
  }
  const result = new Map<string, Count>();
  for (const row of input.diagnostics) {
    if (
      typeof row?.filename !== "string" ||
      !row.filename.trim() ||
      row.filename.includes("\0") ||
      typeof row.message !== "string" ||
      !row.message.trim() ||
      (row.code !== undefined && (typeof row.code !== "string" || !row.code.trim()))
    ) {
      throw new EnvironmentError(
        `Invalid or file-less Oxlint diagnostic in ${side}. Check the scan and disable bulk suppressions.`,
      );
    }
    const file = normalizeRepoPath(row.filename.split(path.sep).join("/"), "Oxlint filename");
    const rule = ruleOf(row);
    const key = JSON.stringify([file, rule]);
    const entry = result.get(key) ?? { file, rule, count: 0 };
    entry.count++;
    result.set(key, entry);
  }
  return result;
}

/** Compare full scans. The rename map is keyed by destination, as returned by Git helpers. */
export function lintGrowth(
  base: unknown,
  head: unknown,
  renames: ReadonlyMap<string, string>,
): Growth[] {
  const previous = counts(base, "base");
  const growth: Growth[] = [];
  for (const { file, rule, count: after } of counts(head, "head").values()) {
    const source = renames.get(file) ?? file;
    const before = previous.get(JSON.stringify([source, rule]))?.count ?? 0;
    if (after > before) growth.push({ file, rule, before, after, added: after - before });
  }
  return growth;
}
