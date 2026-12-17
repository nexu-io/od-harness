import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  constants,
  copyFileSync,
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TextOutcome } from "./diagnostic.ts";
import { linkNodeModules } from "./checkout.ts";
import {
  EnvironmentError,
  isCleanWorkTree,
  listFiles,
  repositoryPrefix,
  repositoryRoot,
} from "./git.ts";
import { oxlintBin } from "./lint-config.ts";
import {
  type Diagnostic as OxlintDiagnostic,
  staleSuppression,
} from "../../scripts/lib/oxlint-diagnostics.ts";
import { maintenanceHint, oxlintFailures } from "./oxlint-report.ts";
import {
  SUPPRESSIONS,
  formatSuppressions,
  parseSuppressions,
  type Suppressions,
  totals,
} from "./suppressions.ts";

function count(data: Suppressions): number {
  return [...totals(data).values()].reduce((sum, value) => sum + value, 0);
}

function lint(cwd: string, bin: string, prune: boolean): OxlintDiagnostic[] {
  const args = [bin, "--deny-warnings", "--format", "json"];
  if (prune) args.push("--prune-suppressions");
  const result = spawnSync(process.execPath, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status === 0) return [];
  const detail = result.error?.message || result.stderr || result.stdout || String(result.status);
  if (result.status !== 1) throw new EnvironmentError(`Oxlint could not complete: ${detail}`);
  return oxlintFailures(result.stdout, detail);
}

function describe(row: OxlintDiagnostic): string {
  const span = row.labels?.[0]?.span;
  const at = row.filename ? `${row.filename}:${span?.line ?? 1}:${span?.column ?? 1} ` : "";
  const rule = row.code ? `[${row.code}] ` : "";
  const fix = maintenanceHint(row);
  return `${at}${rule}${row.message}${fix ? ` ${fix}` : ""}`;
}

function readBaseline(file: string): string | undefined {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile() || stat.nlink !== 1)
    throw new EnvironmentError(`${SUPPRESSIONS} must be a regular file without links.`);
  return readFileSync(file, "utf8");
}

// Oxlint writes to a fixed path, even when pruning fails. Copy working files
// (including edits and untracked inputs for --check), never link the baseline.
function pruneCopy(cwd: string, bin: string, original: string): Suppressions | OxlintDiagnostic[] {
  const top = repositoryRoot(cwd);
  const root = mkdtempSync(path.join(tmpdir(), "od-harness-prune-"));
  try {
    const dir = path.join(root, repositoryPrefix(cwd));
    const file = path.join(dir, SUPPRESSIONS);
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, original, { flag: "wx" });
    const links: [string, string][] = [];
    for (const name of listFiles(top)) {
      const target = path.join(root, name);
      if (target === file) continue;
      const source = path.join(top, name);
      const stat = lstatSync(source, { throwIfNoEntry: false });
      if (!stat || stat.isDirectory()) continue;
      mkdirSync(path.dirname(target), { recursive: true });
      if (stat.isSymbolicLink()) links.push([source, target]);
      else if (stat.isFile())
        copyFileSync(source, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      else throw new EnvironmentError(`Cannot copy ${name} for baseline refresh.`);
    }
    linkNodeModules({ top, root });
    // Create symlinks last so no destination can traverse a copied link.
    for (const [source, target] of links)
      cpSync(source, target, { verbatimSymlinks: true, errorOnExist: true, force: false });
    const rows = lint(dir, bin, true);
    if (rows.length) return rows;
    const output = readBaseline(file);
    if (output === undefined) throw new EnvironmentError(`Oxlint removed ${SUPPRESSIONS}.`);
    return parseSuppressions(output, SUPPRESSIONS);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function replaceBaseline(file: string, original: string, content: string): void {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, content, { flag: "wx", mode: lstatSync(file).mode });
    if (readBaseline(file) !== original)
      throw new EnvironmentError(`${SUPPRESSIONS} changed during refresh. Retry.`);
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

function measure(cwd: string, bin: string, original: string, before: Suppressions) {
  const after = pruneCopy(cwd, bin, original);
  if (Array.isArray(after)) return after;
  for (const [name, rules] of Object.entries(after)) {
    if (
      !Object.hasOwn(before, name) ||
      Object.entries(rules).some(
        ([rule, entry]) => entry.count > (before[name]?.[rule]?.count ?? -1),
      )
    )
      throw new EnvironmentError(`Oxlint added suppressions for ${name} during pruning.`);
  }
  const removed = count(before) - count(after);
  const content = formatSuppressions(after);
  const changed = content !== formatSuppressions(before);
  return { removed, content, changed };
}

// A failed count must never turn an existing warning into a CI failure or
// hide the original finding in blocking mode.
export function remainingSlack(cwd: string, bin: string): string {
  const unavailable =
    "Count unavailable. Run `od-harness baseline refresh --check` to investigate. ";
  try {
    const original = readBaseline(path.join(cwd, SUPPRESSIONS));
    if (original !== undefined) {
      const result = measure(cwd, bin, original, parseSuppressions(original, SUPPRESSIONS));
      if (!Array.isArray(result) && result.changed)
        return `${result.removed} unused suppression${result.removed === 1 ? "" : "s"}. `;
    }
  } catch {
    return unavailable;
  }
  return unavailable;
}

export function runBaselineRefresh(cwd: string, check: boolean): TextOutcome {
  if (!check && !isCleanWorkTree(cwd)) {
    return {
      ok: false,
      notes: [],
      errors: [
        "Commit or stash staged, unstaged and untracked changes before running baseline refresh.",
      ],
    };
  }
  const file = path.join(cwd, SUPPRESSIONS);
  const original = readBaseline(file);
  const before = original === undefined ? undefined : parseSuppressions(original, SUPPRESSIONS);
  const bin = oxlintBin(cwd);
  if (!bin)
    throw new EnvironmentError("Install the repository dependencies to make Oxlint available.");

  // Oxlint can write a pruned file even on failure. Check for real findings first.
  const rows = lint(cwd, bin, false);
  const errors = rows.filter((row) => !staleSuppression(row));
  if (errors.length)
    return {
      ok: false,
      errors: errors.map(describe),
      notes: rows.some(staleSuppression)
        ? ["Baseline slack detected alongside lint findings."]
        : [],
    };
  if (original === undefined || !before)
    return { ok: true, errors: [], notes: [`no ${SUPPRESSIONS} present`] };
  const result = measure(cwd, bin, original, before);
  if (Array.isArray(result)) return { ok: false, errors: result.map(describe), notes: [] };
  const { removed, content, changed } = result;
  if (rows.length && !changed)
    throw new EnvironmentError("Oxlint reported unused suppressions but pruning removed none.");
  if (check) {
    const slack = `${removed} unused suppression${removed === 1 ? "" : "s"}${changed && !removed ? " (obsolete entries)" : ""} in the working tree`;
    return changed
      ? { ok: false, errors: [slack], notes: [] }
      : { ok: true, errors: [], notes: [slack] };
  }
  if (changed) {
    if (!isCleanWorkTree(cwd))
      throw new EnvironmentError("Working tree changed during refresh. Retry.");
    replaceBaseline(file, original, content);
  }
  return { ok: true, errors: [], notes: [`${SUPPRESSIONS}: +0 -${removed} suppressions`] };
}
