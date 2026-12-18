import { appendFileSync, closeSync, openSync, writeFileSync } from "node:fs";
import path from "node:path";
import { childEnv } from "./child-env.ts";
import { diagnosticMessage, type Diagnostic, type VerifyCheck } from "./diagnostic.ts";
import { escapeAnnotationData, escapeAnnotationProperty } from "./github-annotation.ts";

export interface VerifyRun {
  phase: "arguments" | "worktree" | "config" | "base" | "checks" | "output";
  base?: string;
  checks?: VerifyCheck[];
  changedFiles?: string[];
  durationMs?: number;
}

function annotation(item: Diagnostic, level: string): void {
  const location = item.file
    ? ` file=${escapeAnnotationProperty(item.file)},line=${Number.isInteger(item.line) && (item.line ?? 0) > 0 ? item.line : 1}`
    : "";
  console.error(
    `::${level}${location}::${escapeAnnotationData(diagnosticMessage(item).slice(0, 4000))}`,
  );
}

function summary(verdict: string, run: VerifyRun, checks: VerifyCheck[]): string {
  const rows = checks.slice(0, 100).map((check) => {
    const id = check.id.slice(0, 120).replace(/[^a-zA-Z0-9_./-]/g, "?");
    const reason = check.status === "skipped" ? check.notes?.[0] : "";
    return `- \`${id}\` ${check.status} (${check.diagnostics.length} diagnostics)${reason ? " " + reason.replace(/[^a-zA-Z0-9 ./-]/g, "?").slice(0, 150) : ""}`;
  });
  if (checks.length > rows.length)
    rows.push(`- ${checks.length - rows.length} more checks in JSON`);
  return (
    [
      `### od-harness verify — ${verdict}`,
      "",
      `Base \`${run.base ?? "unresolved"}\` · ${run.phase}`,
      "",
      ...rows,
      "",
    ].join("\n") + "\n"
  );
}

export function finishVerify(
  run: VerifyRun,
  cwd: string,
  advisory: boolean,
  file: string | undefined,
  exit: number,
  error?: unknown,
): number {
  const checks = run.checks ?? [];
  const diagnostics = checks.flatMap((check) => check.diagnostics);
  const checkDiagnosticCount = diagnostics.length;
  const notes = checks.flatMap((check) => check.notes ?? []);
  function failure(cause: unknown): void {
    exit = 2;
    diagnostics.push({
      kind: `verify/${run.phase}`,
      file: "",
      line: 1,
      message: cause instanceof Error ? cause.message : String(cause),
    });
  }
  if (error !== undefined) failure(error);
  function result() {
    return {
      version: 1,
      mode: "ci",
      verdict: exit === 0 ? "clean" : exit === 1 ? "findings" : "unverified",
      ok: exit === 0,
      rawExit: exit,
      exitCode: exit,
      processExit: advisory && exit === 1 ? 0 : exit,
      phase: run.phase,
      base: run.base ?? null,
      changedFiles: run.changedFiles ?? [],
      durationMs: run.durationMs ?? 0,
      summary: `${checks.length} checks`,
      checks,
      notes,
      diagnostics,
    };
  }
  const summaryFile = advisory ? childEnv({}).GITHUB_STEP_SUMMARY : undefined;
  const summaryPath = summaryFile?.trim() ? summaryFile : undefined;
  let fd: number | undefined;
  try {
    if (file) {
      const destination = path.resolve(cwd, file);
      if (summaryPath && destination === path.resolve(cwd, summaryPath))
        throw new Error("Use a separate result file and step summary.");
      fd = openSync(destination, "wx", 0o600);
    }
  } catch (cause) {
    run.phase = "output";
    failure(cause);
  }
  try {
    if (summaryPath) appendFileSync(summaryPath, summary(result().verdict, run, checks));
  } catch (cause) {
    run.phase = "output";
    failure(cause);
  }
  if (fd !== undefined) {
    try {
      try {
        writeFileSync(fd, JSON.stringify(result()) + "\n");
      } finally {
        closeSync(fd);
      }
    } catch (cause) {
      run.phase = "output";
      failure(cause);
    }
  }
  const report = result();
  console.log(JSON.stringify(report));
  for (const check of checks) {
    for (const item of check.diagnostics) {
      annotation(
        item,
        item.severity === "notice"
          ? "notice"
          : advisory && check.status === "failed"
            ? "warning"
            : "error",
      );
    }
    if (check.status === "passed")
      for (const note of check.notes ?? [])
        console.error(`::notice::${escapeAnnotationData(note)}`);
  }
  for (const item of diagnostics.slice(checkDiagnosticCount)) annotation(item, "error");
  console.error(`od-harness verify: ${report.verdict} (${report.summary})`);
  return report.processExit;
}
