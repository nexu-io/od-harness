import path from "node:path";
import { isGitHubActions } from "./child-env.ts";
import type { DiagnosticReport, GateOutcome, TextOutcome } from "./diagnostic.ts";
import { UsageError, repositoryPrefix } from "./git.ts";
import { reportDiagnostic } from "./report.ts";

export function print(command: string, outcome: TextOutcome, summary: string): number {
  for (const note of outcome.notes) console.log(`od-harness ${command}: ${note}`);
  if (outcome.ok) {
    console.log(`od-harness ${command}: OK${summary ? ` (${summary})` : ""}`);
    return 0;
  }
  console.error(`od-harness ${command}: FAILED`);
  for (const error of outcome.errors) console.error(`  ${error}`);
  return 1;
}

export type Format = "text" | "json" | "github";

export const formatOption: { type: "string" } = { type: "string" };

export function outputFormat(value: string | undefined): Format {
  if (value === undefined || value === "text") return "text";
  if (value === "json" || value === "github") return value;
  throw new UsageError(`unknown format ${JSON.stringify(value)} (expected text, json or github)`);
}

export function printReport(report: DiagnosticReport): void {
  console.log(JSON.stringify(report));
}

export function printGate(
  command: string,
  outcome: GateOutcome & { skipped?: string },
  summary: string,
  format: Format,
  relativeTo?: string,
): number {
  const status = outcome.ok ? 0 : 1;
  const skipped = outcome.skipped === undefined ? "" : `skipped: ${outcome.skipped}.`;
  if (format === "text") {
    if (skipped) console.warn(`od-harness ${command}: ${skipped}`);
    else print(command, outcome, summary);
    // The existing text presentation groups some findings and includes command-level guidance.
    if (!isGitHubActions()) return status;
  }

  const prefix = relativeTo && outcome.diagnostics.length > 0 ? repositoryPrefix(relativeTo) : "";
  const diagnostics = outcome.diagnostics.map((diagnostic) => ({
    ...diagnostic,
    file: path.posix.join(prefix, diagnostic.file),
    line: diagnostic.line ?? 1,
  }));
  if (format === "json") {
    const report: DiagnosticReport = { ok: outcome.ok, diagnostics };
    if (summary) report.summary = summary;
    if (skipped) report.notes = [skipped];
    else if (outcome.notes.length > 0) report.notes = outcome.notes;
    printReport(report);
    return status;
  }

  for (const diagnostic of diagnostics) reportDiagnostic(diagnostic, { format: "github" });
  if (format === "github") {
    if (skipped) console.warn(`od-harness ${command}: ${skipped}`);
    else print(command, { ok: outcome.ok, errors: [], notes: [] }, summary);
  }
  return status;
}
