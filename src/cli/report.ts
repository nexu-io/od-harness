import { isGitHubActions } from "./child-env.ts";
import { type Diagnostic, diagnosticMessage } from "./diagnostic.ts";
import { escapeAnnotationData, escapeAnnotationProperty } from "./github-annotation.ts";

export type { Diagnostic, DiagnosticReport, VerifyCheck, VerifyReport } from "./diagnostic.ts";

/** Print one diagnostic to stderr, with a GitHub annotation when requested or in Actions. */
export function reportDiagnostic(
  diagnostic: Diagnostic,
  {
    format = "text",
    annotate = isGitHubActions(),
  }: { format?: "text" | "github"; annotate?: boolean } = {},
): void {
  const { file, line = 1, severity = "error" } = diagnostic;
  const message = diagnosticMessage(diagnostic);
  if (format === "text") console.error(file ? `${JSON.stringify(file)}: ${message}` : message);
  if (format === "github" || annotate) {
    if (!file) {
      console.error(`::${severity}::${escapeAnnotationData(message)}`);
      return;
    }
    const annotationLine = Number.isInteger(line) && line >= 1 ? line : 1;
    const property = escapeAnnotationProperty(file);
    console.error(
      `::${severity} file=${property},line=${annotationLine}::${escapeAnnotationData(message)}`,
    );
  }
}
