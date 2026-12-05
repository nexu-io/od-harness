import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { docsUrl } from "../plugin/meta.ts";
import { EnvironmentError, changedLines } from "./git.ts";
import { SCRIPT_EXTENSIONS, scriptPathspecs } from "./hiding.ts";
import { oxlintBin } from "./lint-config.ts";
import { commandDocs, finding, guidance, type Finding } from "./reporter.ts";
import { SUPPRESSIONS, parseSuppressions } from "./suppressions.ts";
import { commandOutput, invoke } from "./verify-process.ts";

interface Diagnostic {
  code?: string;
  message: string;
  help?: string;
  url?: string;
  filename?: string;
  labels?: { span: { line: number; column: number } }[];
}

const DOCS = commandDocs("verify");
const SCRIPT = new RegExp(`\\.(?:${SCRIPT_EXTENSIONS.join("|")})$`);

function lintFinding(diagnostic: Diagnostic, cwd: string): Finding {
  const rule = diagnostic.code?.replace(/^([\w-]+)\((.+)\)$/, "$1/$2") ?? "lint/diagnostic";
  const file = diagnostic.filename
    ? path.relative(cwd, path.resolve(cwd, diagnostic.filename)).split(path.sep).join("/")
    : null;
  const span = diagnostic.labels?.[0]?.span;
  const parts = guidance(diagnostic.message);
  const stale = diagnostic.help?.includes("--prune-suppressions");
  return finding({
    ruleId: rule,
    file,
    line: span && span.line > 0 ? span.line : null,
    column: span && span.column > 0 ? span.column : null,
    message: parts.get("Violation") ?? diagnostic.message,
    fix:
      parts.get("Fix") ??
      (stale
        ? "Run oxlint --prune-suppressions and review the removed entries."
        : diagnostic.help && !diagnostic.help.includes("--suppress-all")
          ? diagnostic.help
          : "Fix the reported code or configuration and rerun od-harness verify."),
    exemption: parts.get("Exemption") ?? "Review legitimate overrides with the repository owner.",
    docs:
      parts.get("Docs") ??
      (rule.startsWith("od/") ? docsUrl(rule.slice(3)) : (diagnostic.url ?? DOCS)),
  });
}

function addedFindings(cwd: string, base: string, findings: Finding[]): Finding[] {
  const diff = changedLines(cwd, base, scriptPathspecs(SCRIPT_EXTENSIONS));
  const suppressions = path.join(cwd, SUPPRESSIONS);
  const baseline = existsSync(suppressions)
    ? parseSuppressions(readFileSync(suppressions, "utf8"), SUPPRESSIONS)
    : {};
  const byRule = new Map<string, { frozen: number; added: Finding[]; other: Finding[] }>();
  const result: Finding[] = [];
  for (const item of findings) {
    if (!item.file) {
      result.push(item);
      continue;
    }
    const line = item.line;
    const ranges = diff.get(item.file);
    item.isNew =
      line === null ? null : (ranges ?? []).some(([start, end]) => start <= line && line <= end);
    const rules = baseline[item.file];
    const short = item.ruleId.slice(item.ruleId.indexOf("/") + 1);
    const frozen =
      rules?.[item.ruleId]?.count ??
      (item.ruleId.startsWith("od/") ? undefined : rules?.[short]?.count) ??
      0;
    if (frozen === 0) {
      result.push(item);
      continue;
    }
    const key = JSON.stringify([item.file, item.ruleId]);
    const group = byRule.get(key) ?? { frozen, added: [], other: [] };
    (item.isNew ? group.added : group.other).push(item);
    byRule.set(key, group);
  }
  for (const { frozen, added, other } of byRule.values()) {
    const total = added.length + other.length;
    if (total <= frozen) {
      result.push(...added, ...other);
      continue;
    }
    result.push(...added);
    const first = other[0];
    if (first) {
      result.push({
        ...first,
        line: null,
        column: null,
        isNew: null,
        message: `Frozen at ${frozen} violation(s), found ${total} including ${added.length} on changed lines. ${first.message}`,
      });
    }
  }
  return result;
}

function batches(files: string[]): string[][] {
  const groups: string[][] = [[]];
  let current = groups[0] ?? [];
  let bytes = 0;
  for (const file of files) {
    const length = Buffer.byteLength(file) + 12;
    if (bytes + length > 64 * 1024) {
      current = [];
      groups.push(current);
      bytes = 0;
    }
    current.push(`./${file}`);
    bytes += length;
  }
  return groups;
}

export async function lintChanged(
  cwd: string,
  base: string,
  files: string[],
  ci: boolean,
): Promise<{ findings: Finding[]; notes: string[] }> {
  const scripts = files.filter((file) => SCRIPT.test(file));
  if (!ci && scripts.length === 0) return { findings: [], notes: [] };
  const bin = oxlintBin(cwd);
  if (!bin)
    throw new EnvironmentError("Install the repository dependencies to make Oxlint available.");
  const diagnostics: Diagnostic[] = [];
  let failed = false;
  for (const batch of batches(ci ? [] : scripts)) {
    const args = ["--deny-warnings", "--format", "json"];
    if (!ci) {
      if (existsSync(path.join(cwd, ".oxlintrc.json"))) args.push("-c", ".oxlintrc.json");
      args.push("--no-error-on-unmatched-pattern", "--", ...batch);
    }
    const output = await invoke(cwd, base, process.execPath, [bin, ...args]);
    if (output.code === 0) continue;
    let rows: Diagnostic[];
    try {
      const report = JSON.parse(output.stdout) as { diagnostics?: Diagnostic[] };
      if (!Array.isArray(report.diagnostics)) throw new TypeError("missing diagnostics");
      rows = report.diagnostics;
    } catch {
      throw new EnvironmentError(
        `Oxlint could not complete: ${commandOutput(output) || output.problem || output.code}`,
      );
    }
    failed = true;
    diagnostics.push(...rows);
  }
  if (!failed) return { findings: [], notes: [] };
  const rows = diagnostics.filter(
    (item) => !item.help?.includes("--suppress-all") || item.filename,
  );
  const findings = addedFindings(
    cwd,
    base,
    (rows.length ? rows : diagnostics).map((item) => lintFinding(item, cwd)),
  );
  if (!findings.length) {
    throw new EnvironmentError(
      "Oxlint failed without diagnostics. Run oxlint --deny-warnings to inspect the failure.",
    );
  }
  return { findings, notes: [] };
}
