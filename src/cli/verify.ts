import { mkdtempSync, realpathSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { historyReport } from "../history/report.ts";
import { maskingReport } from "../masking/report.ts";
import { startLoad, verifyTimings } from "../perf/report.ts";
import { captureEvidence, checkEvidence, matchingEvidence } from "../hook/runtime/evidence.ts";
import { changesFingerprint } from "../hook/runtime/fingerprints.ts";
import { HookIO } from "../hook/runtime/io.ts";
import { snapshotForVerifyReceipt, writeVerifyReceipt } from "../hook/runtime/receipt.ts";
import { hasUnverifiedStop } from "../hook/runtime/state.ts";
import { compilePathPatterns } from "../plugin/utils/paths.ts";
import { agentDiagnostics, instructionPathsChanged, runAgentsDocs } from "./agents/docs.ts";
import { childEnv, isGitHubActions, verifyThrottleEnv } from "./child-env.ts";
import {
  diagnosticMessage,
  type Diagnostic,
  type DiagnosticReport,
  type VerifyCheck,
  type VerifyReport,
} from "./diagnostic.ts";
import { type Format, printReport } from "./gate-output.ts";
import {
  EnvironmentError,
  changedFiles,
  listFiles,
  repositoryPrefix,
  comparisonBase,
  resolveRef,
} from "./git.ts";
import { escapeAnnotationData } from "./github-annotation.ts";
import { lintScopeViolations } from "./lint-scope.ts";
import { reportDiagnostic } from "./report.ts";
import {
  readVerifyConfig,
  verifyBase,
  type TestProject,
  type VerifyConfig,
} from "./verify-config.ts";
import { lintChanged } from "./verify-lint.ts";
import type { VerifyOptions } from "./verify-options.ts";
import {
  commandOutput,
  invoke,
  type ProcessOutput,
  shellCommand,
  type VerifyInvoke,
  vitestBin,
} from "./verify-process.ts";
import type { VerifyRun } from "./verify-result.ts";
import { acquireVerifySlot } from "./verify-slot.ts";
import { selectTests, testCandidates } from "./verify-tests.ts";

const DOCS = "https://github.com/nexu-io/od-harness/blob/main/docs/verify.md";
const NO_TESTS = /^(?:\s*(?:ℹ|#) tests 0\s*$|\s*No (?:test files|tests) found\b)/im;
const MAX_TEXT_DIAGNOSTICS = 20;
const MAX_LINT_LOCATIONS = 10;

type Options = VerifyOptions & {
  cwd: string;
  cli: string;
  result?: VerifyRun;
  atHead?: boolean;
  throttle?: () => Record<string, string>;
};

type Status = VerifyCheck["status"];

interface Result extends DiagnosticReport {
  status?: Status;
  rawExit?: number | null;
  annotations?: string[];
}

type Check = VerifyCheck & Pick<Result, "annotations">;

interface Task {
  id: string;
  run(): Promise<Result>;
  needs?: Task[];
  after?: Task[];
}

function failedCheck(id: string, message: string, fix: string, status: Status = "failed"): Result {
  return {
    status,
    ok: false,
    diagnostics: [{ kind: id, file: "", line: 1, message, fix, docs: DOCS }],
  };
}

function success(): Result {
  return { ok: true, diagnostics: [] };
}

async function execute(task: Task): Promise<Check> {
  const start = performance.now();
  let result: Result;
  try {
    result = await task.run();
  } catch (error) {
    result = failedCheck(
      task.id,
      error instanceof Error ? error.message : String(error),
      `Resolve the reported setup problem and rerun od-harness verify (${task.id}).`,
      "error",
    );
  }
  return {
    id: task.id,
    ...result,
    status: result.status ?? (result.ok ? "passed" : "failed"),
    durationMs: Math.round(performance.now() - start),
  };
}

async function runTasks(tasks: Task[]): Promise<Check[]> {
  const pending = new Set(tasks);
  const active = new Map<Task, Promise<Task>>();
  const finished = new Map<Task, Check>();
  while (pending.size > 0 || active.size > 0) {
    for (const task of pending) {
      if (active.size >= 3) break;
      if ([...(task.needs ?? []), ...(task.after ?? [])].some((dep) => !finished.has(dep)))
        continue;
      pending.delete(task);
      const blocked = task.needs?.find((dep) => finished.get(dep)?.status !== "passed");
      if (blocked) {
        finished.set(task, {
          id: task.id,
          durationMs: 0,
          status: "skipped",
          ok: true,
          diagnostics: [],
          notes: [`Requires ${blocked.id} to pass.`],
        });
      } else {
        active.set(
          task,
          execute(task).then((check) => {
            finished.set(task, check);
            return task;
          }),
        );
      }
    }
    if (active.size > 0) active.delete(await Promise.race(active.values()));
  }
  return tasks.flatMap((task) => finished.get(task) ?? []);
}

function checkCommand(id: string, run: string, output: ProcessOutput, codes?: number[]): Result {
  const raw = codes ? { rawExit: output.code } : {};
  if (output.code === 0) return { ...success(), ...raw };
  const detail = commandOutput(output)
    .split(/\r?\n/)
    .filter(Boolean)
    .slice(-20)
    .join("\n")
    .slice(-8000);
  const reason = output.problem ? "could not start" : `exited with status ${output.code}`;
  const status =
    output.problem ||
    output.code === 126 ||
    output.code === 127 ||
    (codes && !codes.includes(output.code ?? -1))
      ? "error"
      : "failed";
  return {
    ...raw,
    ...failedCheck(
      id,
      `${run} ${reason}.${detail ? `\n${detail}` : ""}`,
      `Run \`${run}\`, address the reported errors, then rerun od-harness verify.`,
      status,
    ),
  };
}

async function harnessGate(
  runProcess: VerifyInvoke,
  { cli, mode, atHead }: Options,
  gate: string,
  ref: string,
): Promise<Result> {
  const ci = mode === "ci";
  // Pin rewinds and exact manual comparisons. Only --base accepts a merge base at HEAD.
  const incremental = gate === "size" || gate === "ratchet";
  const flag = ci && incremental && !atHead ? "--base-sha" : "--base";
  const output = await runProcess(
    process.execPath,
    [cli, gate, flag, ref, "--format", "json"],
    !ci && (incremental || gate === "openapi-compat")
      ? { GITHUB_ACTIONS: "false", CI: "false" }
      : undefined,
  );
  try {
    const report = JSON.parse(output.stdout) as DiagnosticReport;
    if (
      !Array.isArray(report.diagnostics) ||
      typeof report.ok !== "boolean" ||
      (output.code !== 0 && output.code !== 1) ||
      report.ok !== (output.code === 0)
    ) {
      throw new TypeError("invalid gate report");
    }
    return report;
  } catch {
    throw new EnvironmentError(
      `Could not read ${gate} result: ${commandOutput(output) || output.problem || output.code}`,
    );
  }
}

function noTests(id: string, detail: string, strict = false): Result {
  return failedCheck(
    id,
    detail,
    "Add or restore a matching <stem>*.test.* file, or correct the runner configuration and verify.tests paths or roots.",
    strict ? "error" : "failed",
  );
}

async function runTests(
  cwd: string,
  runProcess: VerifyInvoke,
  ci: boolean,
  project: TestProject,
  id: string,
  files: string[],
  strict = false,
): Promise<Result> {
  if (!ci && files.length === 0) return noTests(id, "No test files matched the changed files.");
  if (ci && project.run) {
    const output = await runProcess("bash", ["-eo", "pipefail", "-c", project.run]);
    if (NO_TESTS.test(commandOutput(output)))
      return noTests(id, "The full test command ran zero tests.", strict);
    return checkCommand(id, project.run, output, project.findingExitCodes);
  }
  if (project.runner === "node-test") {
    const inputs = ci ? (project.glob ? [project.glob] : []) : files;
    const args = ["--test", "--test-reporter=tap", ...inputs];
    const output = await runProcess(process.execPath, args);
    if (NO_TESTS.test(commandOutput(output))) return noTests(id, "Node ran zero tests.", strict);
    if (
      strict &&
      (!/^# (pass|fail) [1-9]\d*\s*$/m.test(output.stdout) ||
        // File failures have adjacent top-level TAP fields. Assertion diffs can nest exitCode.
        /^  exitCode: \d+\r?\n  signal:/m.test(output.stdout) ||
        (output.code === 1) !== /^# fail [1-9]\d*\s*$/m.test(output.stdout))
    ) {
      const detail = commandOutput(output).slice(-8000);
      throw new EnvironmentError(`Node did not report a completed test run.\n${detail}`);
    }
    return checkCommand(id, shellCommand("node", args), output, strict ? [1] : undefined);
  }
  const dir = mkdtempSync(path.join(tmpdir(), "od-harness-vitest-"));
  const report = path.join(dir, "result.json");
  try {
    const args = ["run", "--reporter=json", "--outputFile", report];
    if (project.config) args.push("--config", project.config);
    args.push(...files);
    const bin = vitestBin(cwd, project.config);
    const output = bin
      ? await runProcess(process.execPath, [bin, ...args])
      : await runProcess("vitest", args);
    const rerunArgs = ["run", ...(project.config ? ["--config", project.config] : [])];
    const rerun = shellCommand("vitest", rerunArgs);
    try {
      const { testResults, success: passed } = JSON.parse(readFileSync(report, "utf8")) as {
        success: boolean;
        testResults: {
          name: string;
          status: string;
          message?: string;
          assertionResults: { status: string }[];
        }[];
      };
      if (strict) {
        const failed = testResults.some((suite) => suite.status === "failed");
        if (
          output.code !== (failed ? 1 : 0) ||
          passed !== !failed ||
          !testResults.some((suite) =>
            suite.assertionResults.some(
              (test) => test.status === "passed" || test.status === "failed",
            ),
          ) ||
          testResults.some(
            (suite) =>
              !["passed", "failed", "pending", "skipped"].includes(suite.status) ||
              (suite.status === "failed") !==
                suite.assertionResults.some((test) => test.status === "failed"),
          )
        ) {
          const detail = testResults
            .filter(({ status, message }) => status === "failed" && message?.trim())
            .map(({ name, message }) => `${name}: ${message}`)
            .join("\n")
            .slice(0, 8000);
          throw new EnvironmentError(
            `Vitest did not report a completed test run.\n${detail || commandOutput(output)}`,
          );
        }
      }
      if (testResults.length === 0) return noTests(id, "Vitest ran zero test files.");
      if (output.code !== 0) {
        const failures = testResults.filter(({ status }) => status === "failed");
        if (failures.length > 0) {
          const prefix = repositoryPrefix(cwd);
          return {
            ok: false,
            diagnostics: failures.map(({ name, message }) => ({
              kind: id,
              file: path.posix.join(prefix, path.relative(cwd, name).split(path.sep).join("/")),
              line: 1,
              message: message?.trim().slice(0, 2000) || "A Vitest suite failed.",
              fix: `Run \`${shellCommand("vitest", [...rerunArgs, name])}\` and fix the reported failures.`,
              docs: DOCS,
            })),
          };
        }
      }
    } catch (error) {
      if (strict && error instanceof EnvironmentError) throw error;
      if (strict)
        throw new EnvironmentError(
          `Invalid Vitest result: ${String(error)}. ${commandOutput(output)}`,
        );
      if (NO_TESTS.test(commandOutput(output))) return noTests(id, "Vitest ran zero test files.");
      if (output.code === 0)
        throw new EnvironmentError(`Vitest produced no readable JSON report: ${String(error)}`);
    }
    return checkCommand(id, rerun, output);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}

function commandTask(runProcess: VerifyInvoke, id: string, run: string, codes?: number[]): Task {
  return {
    id,
    async run() {
      return checkCommand(id, run, await runProcess("bash", ["-eo", "pipefail", "-c", run]), codes);
    },
  };
}

function checkRegistry(
  options: Options,
  config: VerifyConfig,
  base: string,
  changed: string[],
  present: string[],
  annotate: boolean,
  runProcess: VerifyInvoke,
): Task[] {
  const { cwd, mode } = options;
  const ci = mode === "ci";
  const strict = options.strictChecks;
  const quick = mode === "quick";
  const touches = (globs: string[]): boolean => changed.some(compilePathPatterns(globs));
  const tasks: Task[] = [];
  if (!options.skipLintScope) {
    tasks.push({
      id: "lint-scope",
      async run() {
        const diagnostics = lintScopeViolations(cwd).map((item) => ({
          ...item,
          line: item.line ?? 1,
        }));
        return { ok: diagnostics.length === 0, diagnostics };
      },
    });
  }
  if (config.lint && (ci || present.length > 0)) {
    tasks.push({
      id: "lint",
      run: () => lintChanged(cwd, base, present, ci, annotate, runProcess, options),
    });
  }
  for (const gate of ["size", "ratchet", "clones", "unused"] as const) {
    if (config[gate] && (!quick || (gate !== "clones" && gate !== "unused"))) {
      tasks.push({ id: gate, run: () => harnessGate(runProcess, options, gate, base) });
    }
  }
  if (config.openapiCompat) {
    tasks.push({
      id: "openapi-compat",
      run: () => harnessGate(runProcess, options, "openapi-compat", base),
    });
  }

  const typecheck = config.typecheck
    .filter((project) => ci || touches(project.paths))
    .map((project) =>
      commandTask(runProcess, `typecheck/${project.id}`, project.run, project.findingExitCodes),
    );
  const tests: Task[] = [];
  const presentFiles = new Set(present);
  let files: string[] | undefined;
  for (const project of quick ? [] : config.tests) {
    const candidates = ci ? [] : testCandidates(changed, presentFiles, project);
    if (!ci && candidates.length === 0) continue;
    const selected = ci ? [] : selectTests(cwd, (files ??= listFiles(cwd)), candidates, project);
    if (!ci && selected.length === 0 && candidates.every((file) => !presentFiles.has(file))) {
      continue;
    }
    const id = `tests/${project.id}`;
    tests.push({ id, run: () => runTests(cwd, runProcess, ci, project, id, selected, strict) });
  }
  const prepare = config.prepare
    .filter(
      ({ when }) =>
        ci ||
        (when.includes("typecheck") && typecheck.length > 0) ||
        (when.includes("tests") && tests.length > 0),
    )
    .map(({ run }, i) => commandTask(runProcess, `prepare/${i + 1}`, run, strict ? [] : undefined));
  for (const [i, task] of prepare.entries()) {
    const previous = prepare[i - 1];
    if (previous) task.needs = [previous];
  }
  for (const task of [...typecheck, ...tests]) task.needs = prepare;

  const extra = config.extra
    .filter(
      ({ when, quick: fast }) => ci || ((!quick || fast) && (when === "always" || touches(when))),
    )
    .map(({ id, run, findingExitCodes }) =>
      commandTask(runProcess, `extra/${id}`, run, findingExitCodes),
    );
  for (const [i, task] of extra.entries()) {
    const previous = extra[i - 1];
    task.after = [...(ci ? prepare : []), ...(previous ? [previous] : [])];
  }

  if (config.agentsDocs && (ci || instructionPathsChanged(cwd, changed, config.agentsDocs.paths))) {
    tasks.push({
      id: "agents-docs",
      async run() {
        const { ok, checked, findings } = runAgentsDocs({ cwd });
        return { ok, diagnostics: agentDiagnostics(findings), summary: `${checked} files checked` };
      },
    });
  }
  const checks = [...tasks, ...prepare, ...typecheck, ...tests, ...extra];
  // The enclosing Stop owns this check, even when it reuses a verification receipt.
  if (!ci && childEnv({}).OD_HARNESS_STOP_CHECK === "1") return checks;
  const rules = config.evidence.filter((rule) => !ci || rule.ci);
  if (!rules.length) return checks;
  const root = realpathSync.native(cwd);
  const io = new HookIO(10_000);
  const selected = matchingEvidence(io, root, base, rules);
  if (!selected.length) return checks;
  const fingerprint = changesFingerprint(io, root, base);
  if (!fingerprint) throw new EnvironmentError("The change moved before runtime verification.");
  const change = { root, base, fingerprint };
  for (const rule of selected) {
    const id = `evidence/${rule.id}`;
    checks.push({
      id,
      after: [...checks],
      async run() {
        const current = new HookIO(10_000);
        if (changesFingerprint(current, root, base) !== fingerprint)
          return failedCheck(
            id,
            "The change moved during verification.",
            "Rerun on the final change.",
          );
        const result =
          ci || options.evidence
            ? await captureEvidence(change, rule, ci, runProcess)
            : checkEvidence(current, change, rule);
        return result.status === "passed"
          ? { ...success(), notes: [result.detail] }
          : failedCheck(
              id,
              result.detail,
              ci
                ? "Fix the evidence producer and rerun CI."
                : "Run od-harness verify --quick --evidence and attach the resulting files.",
              result.status === "unavailable" ? "error" : "failed",
            );
      },
    });
  }
  return checks;
}

export async function runVerify(options: Options): Promise<number> {
  const { cwd } = options;
  const start = performance.now();
  if (options.mode !== "ci" && hasUnverifiedStop(cwd)) {
    console.error(
      "NOT VERIFIED: the previous Stop check could not verify changes in this worktree.",
    );
  }
  if (options.result) options.result.phase = "config";
  const config = readVerifyConfig(cwd, options.strictChecks);
  if (options.baselineSlack && !config.lint)
    throw new EnvironmentError("--baseline-slack requires verify.lint to be enabled.");
  if (options.result) options.result.phase = "base";
  const base =
    options.mode === "ci"
      ? comparisonBase(cwd, options.base, { exact: options.exact, ci: true })
      : verifyBase(cwd, options.base, config.base);
  const atHead = options.mode === "ci" && base === resolveRef(cwd, "HEAD");
  if (options.result) {
    options.result.base = base;
    options.result.phase = "checks";
  }
  const snapshot =
    options.mode === "ci"
      ? undefined
      : snapshotForVerifyReceipt(cwd, base, options.mode, options.skipLintScope);
  let slot: Awaited<ReturnType<typeof acquireVerifySlot>>;
  let exitCode = 2;
  try {
    slot = await acquireVerifySlot(options);
    const throttle = () =>
      slot ? { ...verifyThrottleEnv(slot.activeSlots), OD_HARNESS_NO_SLOT: "1" } : {};
    const runProcess: VerifyInvoke = (bin, args, extraEnv, timeout) =>
      invoke(
        cwd,
        base,
        bin,
        args,
        {
          ...extraEnv,
          ...throttle(),
          OD_HARNESS_VERIFY_BASE_SHA: atHead ? base : "",
        },
        timeout,
      );
    exitCode = await verifyChecks(
      { ...options, throttle, atHead },
      config,
      base,
      start,
      runProcess,
    );
    return exitCode;
  } finally {
    slot?.release();
    if (snapshot) writeVerifyReceipt(snapshot, exitCode);
  }
}

async function verifyChecks(
  options: Options,
  config: VerifyConfig,
  base: string,
  start: number,
  runProcess: VerifyInvoke,
): Promise<number> {
  const { cwd, mode, format } = options;
  const changed = [...new Set(changedFiles(cwd, base, true))].toSorted();
  const present = changed.filter((file) =>
    statSync(path.join(cwd, file), { throwIfNoEntry: false })?.isFile(),
  );
  const annotate = format === "github" || (format === "text" && isGitHubActions());
  const tasks = checkRegistry(options, config, base, changed, present, annotate, runProcess);
  if (options.strictChecks) {
    const ids = new Set(tasks.map((task) => task.id));
    const missing = options.requireChecks?.filter((id) => !ids.has(id));
    if (missing?.length)
      throw new EnvironmentError(`Missing required checks: ${missing.join(", ")}`);
    if (ids.size !== tasks.length) throw new EnvironmentError("Duplicate CI check IDs.");
    if (!ids.size) throw new EnvironmentError("No CI checks are enabled.");
  }
  if (mode === "ci" && tasks.length === 0) {
    tasks.push({
      id: "setup",
      run: async () =>
        failedCheck(
          "verify/no-checks",
          "No CI checks are enabled.",
          "Enable a gate or add a command to verify in .harness/config.json.",
        ),
    });
  }
  const load = childEnv({}).OD_HARNESS_PERF_PROFILE ? startLoad() : undefined;
  const checks = await runTasks(tasks);
  const exitCode = checks.some(({ status }) => status === "error")
    ? 2
    : checks.some(({ status }) => status === "failed")
      ? 1
      : 0;
  const durationMs = Math.round(performance.now() - start);
  if (options.result) {
    Object.assign(options.result, { checks, changedFiles: present, durationMs });
  } else if (format === "json" && exitCode !== 2) {
    const report: VerifyReport = {
      ok: exitCode === 0,
      diagnostics: checks.flatMap((check) => check.diagnostics),
      summary: `${checks.length} checks`,
      mode,
      base,
      changedFiles: present,
      checks,
      exitCode,
      durationMs,
    };
    printReport(report);
  } else {
    if (format !== "json") console.log(`od-harness verify: comparison base: ${base}`);
    printVerify(checks, exitCode, durationMs, format, annotate);
  }
  if (format === "text" && childEnv({}).OD_HARNESS_HISTORY === "1") {
    const report = historyReport(cwd, false, changed);
    if (report) console.log(report);
  }
  if (format === "text" && childEnv({}).OD_HARNESS_MASKING === "1") {
    const advisory = maskingReport(cwd, base);
    if (advisory) console.log(advisory);
  }
  if (exitCode === 0 && load)
    verifyTimings(cwd, base, mode, changed, checks, durationMs, load, format === "json");
  return exitCode;
}

function printVerify(
  checks: Check[],
  exitCode: number,
  durationMs: number,
  format: Format,
  annotate: boolean,
): void {
  for (const check of checks) {
    const write = !check.ok || format === "json" ? console.error : console.log;
    write(`${check.id}: ${check.status} (${check.durationMs} ms)`);
    if (format !== "github") {
      for (const note of check.notes ?? []) write(`  ${note}`);
      if (format === "text" && check.id === "lint") {
        printLintDiagnostics(check.diagnostics);
      } else {
        for (const item of check.diagnostics.slice(0, MAX_TEXT_DIAGNOSTICS))
          reportDiagnostic(item, { annotate: false });
        if (check.diagnostics.length > MAX_TEXT_DIAGNOSTICS)
          write(
            `  ${check.diagnostics.length - MAX_TEXT_DIAGNOSTICS} more diagnostics. Use --format json for all diagnostics.`,
          );
      }
    }
    if (annotate) {
      if (check.id === "lint") {
        for (const note of check.notes ?? [])
          console.error(`::warning title=oxlint::${escapeAnnotationData(note)}`);
      }
      if (check.annotations) {
        for (const annotation of check.annotations) console.error(annotation);
      } else {
        for (const item of check.diagnostics) reportDiagnostic(item, { format: "github" });
      }
    }
  }
  const write = exitCode === 0 ? console.log : console.error;
  write(`od-harness verify: ${exitCode === 0 ? "OK" : "FAILED"} (${durationMs} ms)`);
}

function lintLocation({ file, line, column }: Diagnostic): string {
  return `${JSON.stringify(file)}:${line ?? 1}${column === undefined ? "" : `:${column}`}`;
}

function printLintDiagnostics(diagnostics: Diagnostic[]): void {
  const groups = new Map<string | symbol, Diagnostic[]>();
  for (const item of diagnostics) {
    const key =
      item.rule && item.file ? JSON.stringify([item.rule, diagnosticMessage(item)]) : Symbol();
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  let omitted = 0;
  let displayed = 0;
  for (const group of groups.values()) {
    if (displayed >= MAX_TEXT_DIAGNOSTICS) {
      omitted += group.length;
      continue;
    }
    displayed++;
    const [first] = group;
    if (!first) continue;
    if (!first.rule || !first.file) {
      reportDiagnostic(first, { annotate: false });
      continue;
    }
    console.error(`${lintLocation(first)} [${first.rule}] ${diagnosticMessage(first)}`);
    for (const item of group.slice(1, MAX_LINT_LOCATIONS)) console.error(`  ${lintLocation(item)}`);
    if (group.length > MAX_LINT_LOCATIONS) {
      const files = [...new Set(group.slice(MAX_LINT_LOCATIONS).map((item) => item.file))];
      const shown = files.slice(0, 5).map((file) => JSON.stringify(file));
      const rest =
        files.length > shown.length ? ` and ${files.length - shown.length} more files` : "";
      console.error(
        `  ${group.length - MAX_LINT_LOCATIONS} more locations in ${shown.join(", ")}${rest}. Use --format json for all diagnostics.`,
      );
    }
  }
  if (omitted > 0)
    console.error(`  ${omitted} more diagnostics. Use --format json for all diagnostics.`);
}
