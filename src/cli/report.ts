import { isGitHubActions } from "./child-env.ts";
import { type Diagnostic, diagnosticMessage } from "./diagnostic.ts";

export type { Diagnostic, DiagnosticReport } from "./diagnostic.ts";

// Workflow command data escapes percent and newlines. Properties also escape delimiters.
function escapeData(value: string): string {
  return value.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
}

/** Print one diagnostic to stderr, with a GitHub annotation when requested or in Actions. */
export function reportDiagnostic(
  diagnostic: Diagnostic,
  { format = "text" }: { format?: "text" | "github" } = {},
): void {
  const { file, line = 1 } = diagnostic;
  const message = diagnosticMessage(diagnostic);
  if (format === "text") console.error(`${JSON.stringify(file)}: ${message}`);
  if (format === "github" || isGitHubActions()) {
    const annotationLine = Number.isInteger(line) && line >= 1 ? line : 1;
    const property = escapeData(file).replaceAll(":", "%3A").replaceAll(",", "%2C");
    console.error(`::error file=${property},line=${annotationLine}::${escapeData(message)}`);
  }
}
