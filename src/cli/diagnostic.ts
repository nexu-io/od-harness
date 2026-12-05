export interface Diagnostic {
  file: string;
  line?: number;
  kind: string;
  rule?: string;
  message: string;
  fix?: string;
  exemption?: string;
  docs?: string;
}

export interface DiagnosticReport {
  ok: boolean;
  diagnostics: (Diagnostic & { line: number })[];
  summary?: string;
  notes?: string[];
}

export interface TextOutcome {
  ok: boolean;
  errors: string[];
  notes: string[];
}

export interface GateOutcome extends TextOutcome {
  diagnostics: Diagnostic[];
}

export function diagnosticMessage({ message, fix, exemption, docs }: Diagnostic): string {
  return [
    `Violation: ${message}`,
    fix ? `Fix: ${fix}` : "",
    exemption ? `Exemption: ${exemption}` : "",
    docs ? `Docs: ${docs}` : "",
  ]
    .filter(Boolean)
    .join(" ");
}
