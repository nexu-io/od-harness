// od-harness ratchet --base <ref>: the baselines may only shrink. Compares oxlint-suppressions.json
// and .harness/size-baseline.json in the working tree with the same files at the base ref. A
// baseline that the base does not have may only appear in the adoption change, which adds the
// harness to package.json.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { UsageError, listFilesAt, resolveRef, showFile } from "./git.ts";
import { SIZE_BASELINE, readSizeBaseline } from "./size.ts";

const SUPPRESSIONS = "oxlint-suppressions.json";
const RATCHET_DOCS = "https://github.com/nexu-io/od-harness/blob/main/docs/ratchet.md";
const HARNESS_PACKAGE = "@opendesignai/harness";

export interface RatchetOptions {
  cwd: string;
  base: string;
  suppressions?: string;
  lintConfig?: string;
}

export interface RatchetResult {
  ok: boolean;
  errors: string[];
  notes: string[];
}

type Suppressions = Record<string, Record<string, { count: number }>>;

function parseSuppressions(text: string, origin: string): Suppressions {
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

function totals(suppressions: Suppressions): Map<string, number> {
  const out = new Map<string, number>();
  for (const rules of Object.values(suppressions)) {
    for (const [rule, { count }] of Object.entries(rules))
      out.set(rule, (out.get(rule) ?? 0) + count);
  }
  return out;
}

function readWorking(cwd: string, file: string): string | null {
  const abs = path.join(cwd, file);
  return existsSync(abs) ? readFileSync(abs, "utf8") : null;
}

function harnessVersion(packageJson: string | null): string | null {
  if (packageJson === null) return null;
  try {
    const pkg = JSON.parse(packageJson) as Record<string, Record<string, string> | undefined>;
    return pkg.devDependencies?.[HARNESS_PACKAGE] ?? pkg.dependencies?.[HARNESS_PACKAGE] ?? null;
  } catch {
    return null;
  }
}

/**
 * Why this change may add new rule IDs to an existing baseline: it changed the lint config or the
 * harness version (both owner-reviewed). Null when it changed neither.
 */
function ownerReviewedChange(
  cwd: string,
  commit: string,
  lintConfig: string,
  before: string | null,
  after: string | null,
): string | null {
  const reasons: string[] = [];
  if (showFile(cwd, commit, lintConfig) !== readWorking(cwd, lintConfig)) {
    reasons.push(`${lintConfig} changed`);
  }
  if (before !== after) {
    reasons.push(`${HARNESS_PACKAGE} ${before ?? "(none)"} → ${after ?? "(none)"}`);
  }
  return reasons.length > 0 ? reasons.join(", ") : null;
}

export function runRatchet(options: RatchetOptions): RatchetResult {
  const { cwd } = options;
  if (!options.base) throw new UsageError("missing --base <ref>");
  const commit = resolveRef(cwd, options.base);
  const suppressionsPath = options.suppressions ?? SUPPRESSIONS;
  const lintConfig = options.lintConfig ?? ".oxlintrc.json";
  const errors: string[] = [];
  const notes: string[] = [];
  const at = `${options.base} (${commit.slice(0, 10)})`;

  const harnessBefore = harnessVersion(showFile(cwd, commit, "package.json"));
  const harnessAfter = harnessVersion(readWorking(cwd, "package.json"));
  // A new rule ID may enter an existing baseline only together with an owner-reviewed change that
  // enabled it: the lint config or the harness version.
  const ownerChange = ownerReviewedChange(cwd, commit, lintConfig, harnessBefore, harnessAfter);
  // A baseline file may only be created by the adoption change: the base does not depend on the
  // harness yet and this change adds it. Upgrades and config changes do not count, so a repository
  // adopted without a baseline stays without one even if a change skips owner review.
  const adoption =
    harnessBefore === null && harnessAfter !== null
      ? `${HARNESS_PACKAGE} (none) → ${harnessAfter}`
      : null;
  const baseFiles = listFilesAt(cwd, commit);
  // Whether a baseline file that the base does not have is accepted (the adoption change). When it
  // is rejected, that one error says to delete the file, so its entries are not reported again.
  const newBaseline = (file: string, fix: string, command: string): boolean => {
    if (adoption !== null) {
      notes.push(
        `${file}: absent at ${at}; adoption change (${adoption}), comparison with the base skipped.`,
      );
      return true;
    }
    const why =
      harnessBefore === null
        ? `This change does not add it.`
        : `${at} already depends on it (${harnessBefore}): a repository that adopted the harness without this baseline never creates one, also not when it upgrades ${HARNESS_PACKAGE} or changes ${lintConfig}. Violations that an upgrade or a config change brings are fixed in that change, not frozen.`;
    errors.push(
      `${file} is new in this change, but ${at} has no such file. A baseline may only be introduced by the adoption change, which adds ${HARNESS_PACKAGE} to package.json. ${why} Fix: ${fix} Never run \`${command}\` to get a change through.`,
    );
    return false;
  };

  // 1. oxlint-suppressions.json
  const headText = readWorking(cwd, suppressionsPath);
  const baseText = showFile(cwd, commit, suppressionsPath);
  if (headText === null) {
    notes.push(`${suppressionsPath}: not present; nothing to compare.`);
  } else {
    const head = parseSuppressions(headText, suppressionsPath);
    for (const file of Object.keys(head)) {
      if (!existsSync(path.join(cwd, file))) {
        errors.push(
          `${suppressionsPath}: still lists ${file}, which no longer exists. Fix: run \`oxlint --prune-suppressions\` (or delete the entry) and commit the result. If the file moved, its debt moves with it only through an owner-reviewed baseline move; do not re-suppress it under the new path.`,
        );
      }
    }
    const rejected =
      baseText === null &&
      !newBaseline(
        suppressionsPath,
        `delete ${suppressionsPath}, run oxlint and fix what it reports.`,
        "oxlint --suppress-all",
      );
    // New files do not get a baseline, also not in the adoption change or with a new rule ID.
    const added = Object.entries(head)
      .filter(([file]) => !baseFiles.has(file) && existsSync(path.join(cwd, file)))
      .map(([file, rules]) => {
        const counts = Object.entries(rules)
          .filter(([, { count }]) => count > 0)
          .map(([rule, { count }]) => `${rule} ${count}`);
        return counts.length > 0 ? `${file} (${counts.join(", ")})` : null;
      })
      .filter((entry) => entry !== null);
    if (added.length > 0 && !rejected) {
      errors.push(
        `${suppressionsPath}: suppresses violations in ${added.length === 1 ? "a file" : `${added.length} files`} that ${at} does not have: ${added.slice(0, 10).join("; ")}${added.length > 10 ? "; …" : ""}. New files do not get a baseline; it only freezes debt that existed when a rule was adopted. Fix: restore the entries from ${options.base}, fix the violations oxlint reports in these files, then run \`oxlint --prune-suppressions\`. If a file was moved or renamed, its debt does not move with it until the owner-reviewed \`od-harness baseline move\` exists; fix the violations in the moved file instead.`,
      );
    }
    if (baseText !== null) {
      const base = parseSuppressions(baseText, `${suppressionsPath}@${options.base}`);
      const baseTotals = totals(base);
      const headTotals = totals(head);
      for (const [rule, headTotal] of [...headTotals].sort(([a], [b]) => a.localeCompare(b))) {
        const baseTotal = baseTotals.get(rule) ?? 0;
        if (headTotal <= baseTotal) {
          if (headTotal < baseTotal) notes.push(`${rule}: ${baseTotal} → ${headTotal}`);
          continue;
        }
        if (baseTotal === 0 && ownerChange !== null) {
          notes.push(
            `${rule}: enters the baseline with ${headTotal} (allowed: ${ownerChange} in this change, which the owner reviews).`,
          );
          continue;
        }
        const grown = Object.entries(head)
          .map(
            ([file, rules]) =>
              [file, (rules[rule]?.count ?? 0) - (base[file]?.[rule]?.count ?? 0)] as const,
          )
          .filter(([, delta]) => delta > 0)
          .map(([file, delta]) => `${file} +${delta}`);
        const where =
          grown.length > 0
            ? ` (${grown.slice(0, 10).join(", ")}${grown.length > 10 ? ", …" : ""})`
            : "";
        errors.push(
          `${suppressionsPath}: ${rule} grew from ${baseTotal} to ${headTotal}${where}. The baseline only freezes debt that existed when the rule was adopted; new violations must be fixed, not suppressed. Fix: restore ${suppressionsPath} from ${options.base}, fix the violations oxlint reports, then run \`oxlint --prune-suppressions\` (it can only shrink the file). Never run \`oxlint --suppress-all\` to get a change through.`,
        );
      }
    }
  }

  // 2. .harness/size-baseline.json
  const headSize = readWorking(cwd, SIZE_BASELINE);
  const baseSize = showFile(cwd, commit, SIZE_BASELINE);
  if (headSize === null) {
    notes.push(`${SIZE_BASELINE}: not present; nothing to compare.`);
  } else {
    const head = readSizeBaseline(headSize, SIZE_BASELINE);
    for (const file of Object.keys(head.files)) {
      if (!existsSync(path.join(cwd, file))) {
        errors.push(
          `${SIZE_BASELINE}: still lists ${file}, which no longer exists. Fix: run \`od-harness size --update\` and commit the result.`,
        );
      }
    }
    if (baseSize === null) {
      const accepted = newBaseline(
        SIZE_BASELINE,
        `delete ${SIZE_BASELINE} and split every file \`od-harness size\` reports.`,
        "od-harness size --init",
      );
      for (const [file, lines] of Object.entries(head.files)) {
        if (accepted && !baseFiles.has(file) && existsSync(path.join(cwd, file))) {
          errors.push(
            `${SIZE_BASELINE}: freezes ${file} (${lines} lines), which ${at} does not have. Only files that were over budget before adoption are frozen; a new file must be split instead. Fix: remove the entry and split the file.`,
          );
        }
      }
    } else {
      const base = readSizeBaseline(baseSize, `${SIZE_BASELINE}@${options.base}`);
      for (const [file, lines] of Object.entries(head.files)) {
        const before = base.files[file];
        if (before === undefined) {
          errors.push(
            `${SIZE_BASELINE}: adds ${file} (${lines} lines). Only files that were over budget at adoption are frozen; a new or newly oversized file must be split instead. Fix: remove the entry and split the file.`,
          );
        } else if (lines > before) {
          errors.push(
            `${SIZE_BASELINE}: raises ${file} from ${before} to ${lines} lines. Frozen files may only shrink. Fix: restore the entry to ${before} and move code out of the file.`,
          );
        } else if (lines < before) {
          notes.push(`${file}: size baseline ${before} → ${lines}`);
        }
      }
    }
  }

  if (errors.length > 0) errors.push(`See ${RATCHET_DOCS}`);
  return { ok: errors.length === 0, errors, notes };
}
