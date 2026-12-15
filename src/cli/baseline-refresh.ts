import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import type { TextOutcome } from "./diagnostic.ts";
import { EnvironmentError, isCleanWorkTree } from "./git.ts";
import { oxlintBin } from "./lint-config.ts";
import {
  type Diagnostic as OxlintDiagnostic,
  staleSuppression,
} from "../../scripts/lib/oxlint-diagnostics.ts";
import { maintenanceHint, oxlintFailures } from "./oxlint-report.ts";
import { SUPPRESSIONS, parseSuppressions, totals } from "./suppressions.ts";

function count(file: string): number {
  const data = parseSuppressions(readFileSync(file, "utf8"), SUPPRESSIONS);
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

export function runBaselineRefresh(cwd: string): TextOutcome {
  if (!isCleanWorkTree(cwd)) {
    return {
      ok: false,
      notes: [],
      errors: [
        "Commit or stash staged, unstaged and untracked changes before running baseline refresh.",
      ],
    };
  }
  const file = path.join(cwd, SUPPRESSIONS);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1))
    throw new EnvironmentError(`${SUPPRESSIONS} must be a regular file without links.`);
  const before = stat ? count(file) : 0;
  const bin = oxlintBin(cwd);
  if (!bin)
    throw new EnvironmentError("Install the repository dependencies to make Oxlint available.");

  // Oxlint can write a pruned file even on failure. Check for real findings first.
  const rows = lint(cwd, bin, false);
  const errors = rows.filter((row) => !staleSuppression(row));
  if (errors.length) return { ok: false, errors: errors.map(describe), notes: [] };
  if (stat) {
    const remaining = lint(cwd, bin, true);
    if (remaining.length) return { ok: false, errors: remaining.map(describe), notes: [] };
  }
  const removed = stat ? before - count(file) : 0;
  return { ok: true, errors: [], notes: [`${SUPPRESSIONS}: +0 -${removed} suppressions`] };
}
