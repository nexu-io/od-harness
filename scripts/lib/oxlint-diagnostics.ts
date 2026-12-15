// Adapter for Oxlint's JSON diagnostics. Unused-directive reports and parse errors carry no rule
// code, only text, so this is the one place that maps that text to a stable category.
export interface Diagnostic {
  code?: string;
  message: string;
  severity?: string;
  help?: string;
  url?: string;
  filename?: string;
  labels?: { span: { line: number; column?: number } }[];
}

export const UNUSED_DIRECTIVE = "(unused disable directive)";
export const PARSE_OR_CONFIG_ERROR = "(no code: parse or config error)";

/** `od(no-raw-fetch)` → `od/no-raw-fetch`; code-less diagnostics → a category. */
export function ruleOf(d: Diagnostic): string {
  if (d.code) return d.code.replace(/^([\w-]+)\((.+)\)$/, "$1/$2");
  if (/^Unused (eslint|oxlint)-disable directive/.test(d.message)) return UNUSED_DIRECTIVE;
  return d.filename ? PARSE_OR_CONFIG_ERROR : "(summary)";
}

// Match the pinned Oxlint housekeeping diagnostic before filtering any summary messages.
export function staleSuppression(row: Diagnostic): boolean {
  return (
    row.filename === "" &&
    row.code === undefined &&
    row.labels?.length === 0 &&
    row.message === "There are suppressions that do not occur anymore." &&
    row.help === "Run `oxlint --prune-suppressions` to remove unused suppressions."
  );
}
