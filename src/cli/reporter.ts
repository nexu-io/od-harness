import { UsageError } from "./git.ts";

export interface Finding {
  ruleId: string;
  file: string | null;
  line: number | null;
  column: number | null;
  message: string;
  fix: string;
  exemption: string;
  docs: string;
  isNew: boolean | null;
  kind?: string;
  target?: string;
  bytes?: number;
  limit?: number;
}

export interface Outcome {
  ok: boolean;
  errors: string[];
  notes: string[];
  findings: Finding[];
}

export type OutputFormat = "text" | "json";
export const formatOption = { type: "string" } as const;
const NO_EXEMPTION = "No exemption.";
const DOCS_ROOT = "https://github.com/nexu-io/od-harness/blob/main";
const DOCUMENTED_COMMANDS = new Set([
  "size",
  "ratchet",
  "clones",
  "unused",
  "baseline move",
  "verify",
]);

export function outputFormat(value?: string, json = false): OutputFormat {
  if (value !== undefined && value !== "text" && value !== "json") {
    throw new UsageError("--format must be text or json");
  }
  if (json && value === "text") throw new UsageError("--json conflicts with --format text");
  return json ? "json" : (value ?? "text");
}

export function commandDocs(command: string): string {
  return DOCUMENTED_COMMANDS.has(command)
    ? `${DOCS_ROOT}/docs/${command.replaceAll(" ", "-")}.md`
    : `${DOCS_ROOT}/README.md`;
}

type FindingInput = Pick<Finding, "ruleId" | "message" | "fix" | "docs"> &
  Partial<Omit<Finding, "ruleId" | "message" | "fix" | "docs">>;

export function finding(input: FindingInput): Finding {
  return {
    file: null,
    line: null,
    column: null,
    isNew: null,
    exemption: NO_EXEMPTION,
    ...input,
  };
}

export function guidance(text: string): Map<string, string> {
  const parts = new Map<string, string>();
  const labels = [...text.matchAll(/(?:^| )(Violation|Fix|Exemption|Docs): /g)];
  for (const [i, label] of labels.entries()) {
    const key = label[1];
    if (key) {
      parts.set(key, text.slice(label.index + label[0].length, labels[i + 1]?.index).trim());
    }
  }
  return parts;
}

type Location = { file: string; message: string };

export function gateReport(
  command: string,
  exemption: string = NO_EXEMPTION,
): {
  errors: string[];
  findings: Finding[];
  add(rule: string, location: string | null | Location[], message: string, fix?: string): void;
} {
  const errors: string[] = [];
  const findings: Finding[] = [];
  return {
    errors,
    findings,
    add(rule, location, message, fix) {
      const embedded = message.lastIndexOf(" Fix: ");
      const violation = embedded < 0 ? message : message.slice(0, embedded);
      const action =
        fix ??
        (embedded === -1
          ? "Follow the remediation in the violation and rerun the gate."
          : message.slice(embedded + " Fix: ".length));
      const locations = Array.isArray(location)
        ? location
        : [{ file: location, message: violation }];
      for (const item of locations) {
        findings.push(
          finding({
            ...item,
            ruleId: `${command.replaceAll(" ", "-")}/${rule}`,
            fix: action,
            exemption,
            docs: commandDocs(command),
          }),
        );
      }
      errors.push(message);
    },
  };
}

export function printJson(report: object): void {
  console.log(JSON.stringify({ version: 1, ...report }));
}

export function printOutcome(
  command: string,
  outcome: Outcome,
  summary: string,
  format: OutputFormat,
): number {
  const { ok, notes, findings } = outcome;
  const exitCode = ok ? 0 : 1;
  if (format === "json") {
    printJson({ command, ok, exitCode, summary, notes, findings });
    return exitCode;
  }
  for (const note of notes) console.log(`od-harness ${command}: ${note}`);
  if (ok) {
    console.log(`od-harness ${command}: OK${summary ? ` (${summary})` : ""}`);
  } else {
    console.error(`od-harness ${command}: FAILED`);
    for (const error of outcome.errors) console.error(`  ${error}`);
  }
  return exitCode;
}

export function formatFinding(item: Finding): string {
  const location = [item.file, item.line, item.column].filter((part) => part !== null).join(":");
  const at = location ? ` ${location}` : "";
  const added = item.isNew ? " [new]" : "";
  const message = item.target ? `${item.target}: ${item.message}` : item.message;
  return `  ${item.ruleId}${at}${added}\n    Violation: ${message}\n    Fix: ${item.fix}\n    Exemption: ${item.exemption}\n    Docs: ${item.docs}`;
}
