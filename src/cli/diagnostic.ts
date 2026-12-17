export interface Diagnostic {
  file: string;
  line?: number;
  column?: number;
  kind: string;
  severity?: "error" | "notice";
  rule?: string;
  message: string;
  fix?: string;
  exemption?: string;
  docs?: string;
  isNew?: boolean;
}

export interface DiagnosticReport {
  base?: string;
  ok: boolean;
  diagnostics: (Diagnostic & { line: number })[];
  summary?: string;
  notes?: string[];
}

export interface VerifyCheck extends DiagnosticReport {
  rawExit?: number | null;
  id: string;
  status: "passed" | "failed" | "error" | "skipped";
  durationMs: number;
}

export interface VerifyReport extends DiagnosticReport {
  mode: "quick" | "default" | "ci";
  base: string;
  changedFiles: string[];
  checks: VerifyCheck[];
  exitCode: 0 | 1;
  durationMs: number;
}

export interface TextOutcome {
  ok: boolean;
  errors: string[];
  notes: string[];
}

export interface GateOutcome extends TextOutcome {
  base?: string;
  diagnostics: Diagnostic[];
}

export function diagnosticMessage({ message, fix, exemption, docs, severity }: Diagnostic): string {
  return [
    `${severity === "notice" ? "Notice" : "Violation"}: ${message}`,
    fix ? `Fix: ${fix}` : "",
    exemption ? `Exemption: ${exemption}` : "",
    docs ? `Docs: ${docs}` : "",
  ]
    .filter(Boolean)
    .join(" ");
}
