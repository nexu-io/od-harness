import {
  type Diagnostic as OxlintDiagnostic,
  ruleOf,
  UNUSED_DIRECTIVE,
  staleSuppression,
} from "../../scripts/lib/oxlint-diagnostics.ts";
import { EnvironmentError } from "./git.ts";

export function oxlintFailures(stdout: string, detail: string): OxlintDiagnostic[] {
  let rows: OxlintDiagnostic[];
  try {
    const report = JSON.parse(stdout) as { diagnostics?: OxlintDiagnostic[] };
    if (!Array.isArray(report.diagnostics)) throw new TypeError("missing diagnostics");
    rows = report.diagnostics;
  } catch {
    throw new EnvironmentError(`Oxlint could not complete: ${detail}`);
  }
  if (!rows.length)
    throw new EnvironmentError(
      "Oxlint failed without diagnostics. Run oxlint --deny-warnings to inspect the failure.",
    );
  return rows;
}

export const REFRESH_HINT =
  "Baseline slack remains. Run `od-harness baseline refresh` in a clean working tree and review the diff.";

export function maintenanceHint(row: OxlintDiagnostic): string | undefined {
  if (staleSuppression(row)) return REFRESH_HINT;
  if (ruleOf(row) === UNUSED_DIRECTIVE)
    return "Remove the unused rule name or the entire unused comment, then rerun Oxlint.";
  return undefined;
}
