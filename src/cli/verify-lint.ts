import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { docsUrl } from "../plugin/meta.ts";
import { childEnv } from "./child-env.ts";
import { remainingSlack } from "./baseline-refresh.ts";
import type { Diagnostic, DiagnosticReport } from "./diagnostic.ts";
import { EnvironmentError, changedLines, repositoryPrefix } from "./git.ts";
import { escapeAnnotationProperty } from "./github-annotation.ts";
import { SCRIPT_EXTENSIONS, scriptPathspecs } from "./hiding.ts";
import { oxlintBin } from "./lint-config.ts";
import {
  type Diagnostic as OxlintDiagnostic,
  staleSuppression,
} from "../../scripts/lib/oxlint-diagnostics.ts";
import { maintenanceHint, oxlintFailures, REFRESH_HINT } from "./oxlint-report.ts";
import { SUPPRESSIONS, parseSuppressions } from "./suppressions.ts";
import type { VerifyOptions } from "./verify-options.ts";
import { commandOutput, type VerifyInvoke } from "./verify-process.ts";

const DOCS = "https://github.com/nexu-io/od-harness/blob/main/docs/verify.md";
const SCRIPT = new RegExp(`\\.(?:${SCRIPT_EXTENSIONS.join("|")})$`);

function lintDiagnostic(diagnostic: OxlintDiagnostic, cwd: string): Diagnostic {
  const rule = diagnostic.code?.replace(/^([\w-]+)\((.+)\)$/, "$1/$2");
  const file = diagnostic.filename
    ? path.relative(cwd, path.resolve(cwd, diagnostic.filename)).split(path.sep).join("/")
    : "";
  const span = diagnostic.labels?.[0]?.span;
  const [, message, fix, exemption, docs] =
    /^Violation: (.*?) Fix: (.*?) Exemption: (.*?) Docs: (\S+)$/s.exec(diagnostic.message) ?? [];
  const item: Diagnostic = {
    kind: "lint",
    file,
    message: message ?? diagnostic.message,
    fix:
      fix ??
      maintenanceHint(diagnostic) ??
      (diagnostic.help && !diagnostic.help.includes("--suppress-all")
        ? diagnostic.help
        : "Fix the reported code or configuration and rerun od-harness verify."),
    exemption: exemption ?? "Review legitimate overrides with the repository owner.",
    docs: docs ?? (rule?.startsWith("od/") ? docsUrl(rule.slice(3)) : (diagnostic.url ?? DOCS)),
  };
  if (rule) item.rule = rule;
  if (span && span.line > 0) item.line = span.line;
  if (span?.column && span.column > 0) item.column = span.column;
  return item;
}

function markChangedLines(cwd: string, base: string, diagnostics: Diagnostic[]): Diagnostic[] {
  const diff = changedLines(cwd, base, scriptPathspecs(SCRIPT_EXTENSIONS));
  const suppressions = path.join(cwd, SUPPRESSIONS);
  const baseline = existsSync(suppressions)
    ? parseSuppressions(readFileSync(suppressions, "utf8"), SUPPRESSIONS)
    : {};
  const byRule = new Map<string, { frozen: number; added: Diagnostic[]; other: Diagnostic[] }>();
  const result: Diagnostic[] = [];
  for (const item of diagnostics) {
    if (!item.file) {
      result.push(item);
      continue;
    }
    const line = item.line;
    const ranges = diff.get(item.file);
    if (line !== undefined) {
      item.isNew = (ranges ?? []).some(([start, end]) => start <= line && line <= end);
    }
    const rules = baseline[item.file];
    const rule = item.rule ?? "";
    const short = rule.slice(rule.indexOf("/") + 1);
    const frozen =
      rules?.[rule]?.count ?? (rule.startsWith("od/") ? undefined : rules?.[short]?.count) ?? 0;
    if (frozen === 0) {
      result.push(item);
      continue;
    }
    const key = JSON.stringify([item.file, rule]);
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
      const grouped = {
        ...first,
        message: `Frozen at ${frozen} violation(s), found ${total} including ${added.length} on changed lines. ${first.message}`,
      };
      delete grouped.line;
      delete grouped.column;
      delete grouped.isNew;
      result.push(grouped);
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
  annotate: boolean,
  runProcess: VerifyInvoke,
  {
    strictChecks: strict,
    baselineSlack: slack,
    throttle,
  }: Pick<VerifyOptions, "strictChecks" | "baselineSlack"> & {
    throttle?: () => Record<string, string>;
  },
): Promise<DiagnosticReport & { annotations?: string[] }> {
  const scripts = files.filter((file) => SCRIPT.test(file));
  if (!ci && scripts.length === 0) return { ok: true, diagnostics: [] };
  const bin = oxlintBin(cwd);
  if (!bin)
    throw new EnvironmentError("Install the repository dependencies to make Oxlint available.");
  const raw: OxlintDiagnostic[] = [];
  let stale: string | undefined;
  for (const batch of batches(ci ? [] : scripts)) {
    const args = ["--deny-warnings", "--format", "json"];
    if (!ci) {
      if (existsSync(path.join(cwd, ".oxlintrc.json"))) args.push("-c", ".oxlintrc.json");
      args.push("--no-error-on-unmatched-pattern", "--", ...batch);
    }
    const output = await runProcess(process.execPath, [bin, ...args]);
    if (strict) {
      let diagnostics: unknown;
      try {
        diagnostics = JSON.parse(output.stdout).diagnostics;
      } catch {
        throw new EnvironmentError(
          `Oxlint produced no readable report: ${commandOutput(output) || output.problem || output.code}`,
        );
      }
      if (
        !Array.isArray(diagnostics) ||
        output.code !== (diagnostics.length ? 1 : 0) ||
        diagnostics.some((row) => typeof row?.message !== "string" || !row.message.trim())
      )
        throw new EnvironmentError(`Invalid Oxlint report for exit ${output.code}.`);
    }
    if (output.code === 0) continue;
    const rows = oxlintFailures(
      output.stdout,
      commandOutput(output) || output.problem || String(output.code),
    );
    for (const row of rows) {
      if (output.code === 1 && staleSuppression(row)) stale = row.message;
      else raw.push(row);
    }
  }
  const block = stale && slack === "error";
  if (!stale && !raw.length) return { ok: true, diagnostics: [] };
  const count =
    stale && ci && !raw.length
      ? remainingSlack(cwd, { bin, env: childEnv(throttle?.() ?? {}) })
      : "";
  const hint = `${count}${REFRESH_HINT}`;
  const maintenance = stale && !block ? { notes: [`Warning: ${hint}`] } : {};
  const prefix = repositoryPrefix(cwd);
  const slackDiagnostics = block
    ? [
        {
          kind: "baseline-slack",
          file: path.posix.join(prefix, SUPPRESSIONS),
          line: 1,
          message: hint,
        },
      ]
    : [];
  if (!raw.length) return { ok: !block, diagnostics: slackDiagnostics, ...maintenance };
  const rows = raw.filter((item) => !item.help?.includes("--suppress-all") || item.filename);
  const diagnostics = markChangedLines(
    cwd,
    base,
    (rows.length ? rows : raw).map((item) => lintDiagnostic(item, cwd)),
  );
  const annotations =
    ci && annotate && !strict && !block
      ? await nativeAnnotations(runProcess, bin, prefix, stale)
      : undefined;
  return {
    ok: false,
    diagnostics: [
      ...slackDiagnostics,
      ...diagnostics.map((item) => ({
        ...item,
        file: item.file ? path.posix.join(prefix, item.file) : "",
        line: item.line ?? 1,
      })),
    ],
    ...maintenance,
    ...(annotations ? { annotations } : {}),
  };
}

async function nativeAnnotations(
  runProcess: VerifyInvoke,
  bin: string,
  prefix: string,
  stale: string | undefined,
): Promise<string[] | undefined> {
  const output = await runProcess(process.execPath, [bin, "--deny-warnings", "--format", "github"]);
  const property = escapeAnnotationProperty(prefix);
  const annotations = output.stdout
    .split(/\r?\n/)
    .filter((line) => /^::(?:error|warning|notice) (?:file|title)=/.test(line))
    // Only replace the exact fileless error already identified in JSON.
    .filter((line) => !stale || line !== `::error title=oxlint::${stale}`)
    .map((line) => line.replace(/^::(?:error|warning|notice) file=/, (start) => start + property));
  return annotations.length > 0 ? annotations : undefined;
}
