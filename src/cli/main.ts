// od-harness CLI. Exit codes: 0 pass, 1 a check failed, 2 usage or environment error.
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runAdopt } from "./adopt.ts";
import { agentDiagnostics, runAgentsDocs } from "./agents/docs.ts";
import { runAgentsSize } from "./agents/size.ts";
import { runAgentsSync } from "./agents/sync.ts";
import { runBaselineMove } from "./baseline-move.ts";
import { runBaselineRefresh } from "./baseline-refresh.ts";
import { runClones } from "./clones.ts";
import { runComments } from "./comments.ts";
import { runCompare } from "./compare.ts";
import { HarnessConfigError } from "./config.ts";
import { diagnosticMessage } from "./diagnostic.ts";
import { runDoctor, runUpgradeDoctor } from "./doctor.ts";
import { systemErrorLine } from "./fs-errors.ts";
import { VERSION } from "../plugin/version.ts";
import { formatOption, outputFormat, print, printGate } from "./gate-output.ts";
import { EnvironmentError, MOVE_SIMILARITY, UsageError, requireWorkTree } from "./git.ts";
import { historyReport } from "../history/report.ts";
import { maskingReport } from "../masking/report.ts";
import { runPerf } from "./perf.ts";
import { runHooksReport } from "./hooks-report.ts";
import { runInit } from "./init.ts";
import { checkLauncherOptions } from "./lint-config.ts";
import { lintScopeViolations } from "./lint-scope.ts";
import { runOpenApiCompat } from "./openapi-compat.ts";
import { runRatchet } from "./ratchet.ts";
import { runSize } from "./size.ts";
import { runUnused } from "./unused.ts";
import { finishVerify, type VerifyRun } from "./verify-result.ts";
import { runVerify } from "./verify.ts";
import { parseVerifyArgs, verifyOptions } from "./verify-options.ts";

function help(): string {
  return `Usage: od-harness <command> [options]

Commands:
  config-check               Check for root options lost in node-runtime overrides.
  lint-scope                 Reject alternate lint configs, .eslintignore and ignored tracked files.
  size [--base <ref>]        File size budget: 800 lines for source, 1,500 for tests and CSS.
                             Over-budget files may only shrink relative to the comparison commit.
                             --merge-base <ref>     compare from the branch point (local default)
                             --update, --init       deprecated aliases for a read-only check
  ratchet --base <ref>       Fail if oxlint-suppressions.json grew
                             since the comparison commit, lists files absent there (unless they
                             moved there), still lists deleted files, or appears outside the
                             adoption change.
                             --merge-base <ref>     instead of --base, for local runs: compare
                                                    with \`git merge-base HEAD <ref>\` (for
                                                    example origin/main); requires common history
                             --suppressions <path>  default: oxlint-suppressions.json
                             --lint-config <path>   default: .oxlintrc.json
  clones --base <ref>        Fail on duplicated code (jscpd) that <ref> does not have.
  unused --base <ref>        Fail on unused files, exports and dependencies (knip) that <ref>
                             does not have.
  comments --base <ref>      Report excess added comment lines as a notice.
  openapi-compat --base <ref> Check OpenAPI 3.x specs against <ref> for N <-> N-1 compatibility.
                             --merge-base <ref>     instead of --base, compare with merge-base
                             --spec <path>          repeatable OpenAPI JSON/YAML path override
                             --mode enforce|shadow  override enforcement mode (default from config)
  agents sync [--check]      Update the managed AGENTS.md block and CLAUDE.md stubs.
                             --check  report drift without writing files
  agents docs [--json]       Check references in agent instruction files.
  agents size [--json]       Check expanded agent instruction sizes and AGENTS.md chains.
  compare --base <ref> --base-report <file> --head-report <file>
                             Block net lint growth per file and rule (Oxlint JSON).
                             --side-by-side <verify.json>  shadow both policies without gating
  verify [--quick | --ci]    Run checks. CI requires --base <ref> or --base-sha <sha>.
    --strict-checks          Validate CI check selection, command exits and tool reports.
    --advisory               Emit strict CI results and allow verified findings.
    --result-file <path>     Write strict CI results to a new JSON file.
    --baseline-slack warn|error  Warn (default) or fail on unused suppressions in CI.
    --evidence               Capture runtime evidence for matching local changes.
                             --no-slot  bypass host verification slots
  baseline refresh [--check] Prune unused lint suppressions in a clean working tree.
                             --check  report unused suppressions without writing files
  baseline move <from> <to>  After moving files (git mv, staged), move their lint suppression
                             entries to the new paths. Each new file must be a rename git
                             sees (git diff -M${MOVE_SIMILARITY}% -l0), as ratchet requires.
                             --suppressions <path>  default: oxlint-suppressions.json
                             --base <ref>           check the move against <ref>; default HEAD
                                                    (a pre-check: ratchet decides)
  adopt [--preset <name>]    Generate advisory CI, configs and an eligible baseline without hooks.
    [--base <ref>]           Check baseline eligibility at the merge base (default origin/main).
                             Extends base first. Repeat --preset to add presets in order.
  init [--check]             Generate repository agent configuration or check it without writing.
  doctor --upgrade           Check tools, generated files and breaking defaults without writing.
    [--clones] [--unused]    Also check tools used outside verify.
  doctor                     Check the installed harness version and Codex hook trust, and
                             list each guardrail as configured, active and exercised.
  history [--known-only]     Review Actions history or the known issues list without gating.
  masking --base <ref>      Advise on skips and looser test or workflow limits.
  perf run|baseline|report   Measure or compare timings without enforcing a gate (perf --help).
  hooks report [--days N]    Summarize local hook decisions (--format text|json).

Options:
  --base-sha <sha>            For size, ratchet and verify --ci, compare with this exact commit
                             on manual runs. Branch pushes require the event before SHA.
  --format text|json|github   Diagnostic output for lint-scope, size, ratchet, clones, unused, comments,
                             openapi-compat, agents docs, agents size and verify (default: text).
  --json                     Print the legacy findings array for agents docs or agents size.
                             Use either --json or --format.
  --version                  Print the version of od-harness.
  --help                     Print this help.

Run from the repository root.`;
}

const VERIFY_USAGE =
  "Usage: od-harness verify [--quick | --ci [--baseline-slack warn|error] [--strict-checks] [--require-checks <ids>] [--advisory] [--result-file <path>]] [--evidence] [--base <ref> | --base-sha <sha>] [--skip lint-scope] [--no-slot] [--json | --format text|json|github]";

/** An option's value, which must not be empty. */
function nonEmpty(option: string, value: string): string {
  if (value.trim() === "") throw new UsageError(`${option} needs a value`);
  return value;
}

function comparisonOptions(values: { base?: string; "base-sha"?: string; "merge-base"?: string }) {
  const sha = values["base-sha"];
  if (sha === undefined)
    return values.base === undefined ? {} : { base: nonEmpty("--base", values.base) };
  if (values.base !== undefined || values["merge-base"] !== undefined)
    throw new UsageError("--base-sha cannot be combined with --base or --merge-base");
  return { base: nonEmpty("--base-sha", sha), exact: true };
}

/** The commands that read the repository: they run inside a git work tree only. */
const REPOSITORY_COMMANDS = [
  "config-check",
  "lint-scope",
  "size",
  "ratchet",
  "clones",
  "unused",
  "openapi-compat",
  "baseline",
  "agents",
  "adopt",
  "init",
  "doctor",
] as const;
type SynchronousRepositoryCommand =
  | Exclude<(typeof REPOSITORY_COMMANDS)[number], "doctor">
  | "comments";

function run(command: string | undefined, rest: string[], cwd: string): number | Promise<number> {
  if (command === "--version" || command === "-v") {
    console.log(VERSION);
    return 0;
  }
  if (command === "history") {
    const { values } = parseArgs({
      args: rest,
      options: { "known-only": { type: "boolean" } },
      strict: true,
    });
    const hints = historyReport(cwd, values["known-only"]);
    if (hints) console.log(hints);
    return 0;
  }
  if (command === "masking") {
    const { values } = parseArgs({
      args: rest,
      options: { base: { type: "string" } },
      strict: true,
    });
    if (!values.base) throw new UsageError("masking requires --base <ref>");
    const report = maskingReport(cwd, values.base);
    if (report) console.log(report);
    return 0;
  }
  if (command === "compare") return runCompare(rest, cwd);
  if (command === "perf") return runPerf(rest, cwd);
  if (command === "hooks") {
    const [sub, ...args] = rest;
    if (sub !== "report") throw new UsageError(`unknown hooks command "${sub ?? ""}"`);
    return runHooksReport(args);
  }
  if (
    command === "baseline" &&
    rest.length === 2 &&
    rest[0] === "refresh" &&
    rest[1] === "--help"
  ) {
    console.log(
      "Usage: od-harness baseline refresh [--check]\nPrune unused suppressions in a clean working tree. Use --check to report them without writing files.",
    );
    return 0;
  }
  if (REPOSITORY_COMMANDS.some((candidate) => candidate === command)) requireWorkTree(cwd);
  if (command === "config-check") {
    parseArgs({ args: rest, strict: true });
    const { errors, notes } = checkLauncherOptions(cwd);
    return print(command, { ok: errors.length === 0, errors, notes }, "");
  }
  if (command === "lint-scope") {
    const { values } = parseArgs({ args: rest, options: { format: formatOption }, strict: true });
    const format = outputFormat(values.format);
    const violations = lintScopeViolations(cwd);
    return printGate(
      "lint-scope",
      {
        ok: violations.length === 0,
        errors: violations.map(
          (item) => `${JSON.stringify(item.file)}: ${diagnosticMessage(item)}`,
        ),
        diagnostics: violations,
        notes: [],
      },
      violations.length === 0 ? "no alternate lint configs or ignored tracked files" : "",
      format,
    );
  }
  if (command === "agents") {
    const [sub, ...args] = rest;
    if (sub === "docs" || sub === "size") {
      const { values } = parseArgs({
        args,
        options: { json: { type: "boolean" }, format: formatOption },
        strict: true,
      });
      if (values.json && values.format !== undefined) {
        throw new UsageError(
          "use either --json or --format (--json prints the legacy findings array)",
        );
      }
      const format = outputFormat(values.format);
      const result = sub === "docs" ? runAgentsDocs({ cwd }) : runAgentsSize({ cwd });
      if (values.json) {
        console.log(JSON.stringify(result.findings));
        return result.ok ? 0 : 1;
      }
      const errors = result.findings.map(
        ({ file, line, target, message, fix }) =>
          `${file}:${line}: ${target}: ${message} Fix: ${fix}`,
      );
      const diagnostics = agentDiagnostics(result.findings);
      return printGate(
        `agents ${sub}`,
        { ok: result.ok, errors, diagnostics, notes: [] },
        `${result.checked} files checked`,
        format,
      );
    }
    if (sub !== "sync") throw new UsageError(`unknown agents command "${sub ?? ""}"`);
    const { values } = parseArgs({ args, options: { check: { type: "boolean" } }, strict: true });
    const result = runAgentsSync({ cwd, check: values.check ?? false });
    return print("agents sync", result, `${result.bytes} B managed block`);
  }
  if (command === "adopt") {
    const { values } = parseArgs({
      args: rest,
      options: { preset: { type: "string", multiple: true }, base: { type: "string" } },
      strict: true,
    });
    return print(
      command,
      runAdopt(
        cwd,
        values.preset ?? [],
        values.base === undefined ? undefined : nonEmpty("--base", values.base),
      ),
      "",
    );
  }
  if (command === "init") {
    const { values } = parseArgs({
      args: rest,
      options: { check: { type: "boolean" } },
      strict: true,
    });
    return print(command, runInit(cwd, values.check ?? false), "");
  }
  if (command === "doctor") {
    const { values } = parseArgs({
      args: rest,
      strict: true,
      options: {
        upgrade: { type: "boolean" },
        clones: { type: "boolean" },
        unused: { type: "boolean" },
      },
    });
    if (values.upgrade) return print(command, runUpgradeDoctor(cwd, values), "");
    if (values.clones || values.unused)
      throw new UsageError("--clones and --unused require doctor --upgrade");
    return runDoctor(cwd).then((result) => print(command, result, ""));
  }
  if (command === "size") {
    const { values } = parseArgs({
      args: rest,
      options: {
        base: { type: "string" },
        "base-sha": { type: "string" },
        "merge-base": { type: "string" },
        update: { type: "boolean" },
        init: { type: "boolean" },
        format: formatOption,
      },
      strict: true,
    });
    if (values.update && values.init) throw new UsageError("use either --update or --init");
    const format = outputFormat(values.format);
    const result = runSize({
      cwd,
      ...comparisonOptions(values),
      mergeBase:
        values["merge-base"] === undefined
          ? undefined
          : nonEmpty("--merge-base", values["merge-base"]),
    });
    if (values.update || values.init)
      result.notes.push(
        "Size budgets now come from Git. Remove the deprecated --init or --update flag.",
      );
    return printGate("size", result, `${result.checked} files checked`, format, cwd);
  }
  if (command === "ratchet") {
    const { values } = parseArgs({
      args: rest,
      options: {
        base: { type: "string" },
        "base-sha": { type: "string" },
        "merge-base": { type: "string" },
        suppressions: { type: "string" },
        "lint-config": { type: "string" },
        format: formatOption,
      },
      strict: true,
    });
    const options: Parameters<typeof runRatchet>[0] = { cwd, ...comparisonOptions(values) };
    if (values["merge-base"] !== undefined) {
      options.mergeBase = nonEmpty("--merge-base", values["merge-base"]);
    }
    if (values.suppressions) options.suppressions = values.suppressions;
    if (values["lint-config"]) options.lintConfig = values["lint-config"];
    const format = outputFormat(values.format);
    return printGate("ratchet", runRatchet(options), "", format, cwd);
  }
  if (command === "comments") {
    const { values } = parseArgs({
      args: rest,
      options: { base: { type: "string" }, format: formatOption, help: { type: "boolean" } },
    });
    if (values.help) {
      console.log("Usage: od-harness comments --base <ref> [--format text|json|github]");
      return 0;
    }
    requireWorkTree(cwd);
    if (values.base === undefined) throw new UsageError("missing --base <ref>");
    const format = outputFormat(values.format);
    return runComments(cwd, nonEmpty("--base", values.base), format);
  }
  if (command === "clones" || command === "unused") {
    const { values } = parseArgs({
      args: rest,
      options: { base: { type: "string" }, format: formatOption },
      strict: true,
    });
    const format = outputFormat(values.format);
    const options = { cwd, base: values.base ?? "" };
    const result = command === "clones" ? runClones(options) : runUnused(options);
    return printGate(command, result, result.summary, format, cwd);
  }
  if (command === "openapi-compat") {
    const { values } = parseArgs({
      args: rest,
      options: {
        base: { type: "string" },
        "merge-base": { type: "string" },
        spec: { type: "string", multiple: true },
        mode: { type: "string" },
        format: formatOption,
      },
      strict: true,
    });
    if (values.mode !== undefined && values.mode !== "enforce" && values.mode !== "shadow") {
      throw new UsageError(
        `unknown mode ${JSON.stringify(values.mode)} (expected enforce or shadow)`,
      );
    }
    const format = outputFormat(values.format);
    const options: Parameters<typeof runOpenApiCompat>[0] = { cwd };
    if (values.base !== undefined) options.base = nonEmpty("--base", values.base);
    if (values["merge-base"] !== undefined) {
      options.mergeBase = nonEmpty("--merge-base", values["merge-base"]);
    }
    if (values.spec !== undefined) {
      options.specs = values.spec.map((item) => nonEmpty("--spec", item));
    }
    if (values.mode !== undefined) options.mode = values.mode;
    const result = runOpenApiCompat(options);
    return printGate(command, result, result.summary, format, cwd);
  }
  if (command === "baseline") {
    const [sub, ...args] = rest;
    if (sub === "refresh") {
      if (args.length && (args.length !== 1 || args[0] !== "--check"))
        throw new UsageError("baseline refresh accepts only --check or --help");
      return print("baseline refresh", runBaselineRefresh(cwd, args[0] === "--check"), "");
    }
    if (sub !== "move") throw new UsageError(`unknown baseline command "${sub ?? ""}"`);
    const { values, positionals } = parseArgs({
      args,
      options: { suppressions: { type: "string" }, base: { type: "string" } },
      allowPositionals: true,
      strict: true,
    });
    const [from, to, ...extra] = positionals;
    if (from === undefined || to === undefined || extra.length > 0) {
      throw new UsageError("baseline move takes exactly two paths: <from> <to>");
    }
    const options: Parameters<typeof runBaselineMove>[0] = { cwd, from, to };
    if (values.suppressions) options.suppressions = values.suppressions;
    if (values.base) options.base = values.base;
    const result = runBaselineMove(options);
    return print("baseline move", result, result.summary ?? "");
  }
  if (command === undefined || command === "help" || command === "--help" || command === "-h") {
    console.log(help());
    return command === undefined ? 2 : 0;
  }
  throw new UsageError(`unknown command "${command}"`);
}

function verify(rest: string[], cwd: string, cli: string): number | Promise<number> {
  const result: VerifyRun = { phase: "arguments" };
  let advisory = false;
  let file: string | undefined;
  try {
    const values = parseVerifyArgs(rest);
    if (values.help) {
      console.log(VERIFY_USAGE);
      return 0;
    }
    advisory = values.advisory ?? false;
    file = values["result-file"];
    const options = verifyOptions(values);
    result.phase = "worktree";
    requireWorkTree(cwd);
    if (!advisory && file === undefined) return runVerify({ cwd, cli, ...options });
    return runVerify({ cwd, cli, ...options, format: "json", result }).then(
      (exit) => finishVerify(result, cwd, advisory, file, exit),
      (error) => finishVerify(result, cwd, advisory, file, 2, error),
    );
  } catch (error) {
    // On parse errors, recover explicit output flags without treating a following option as a path.
    if (result.phase === "arguments") {
      const { tokens } = parseArgs({
        args: rest,
        strict: false,
        tokens: true,
        options: {
          "result-file": { type: "string" },
        },
      });
      advisory = rest.includes("--advisory");
      const token = tokens.findLast((t) => t.kind === "option" && t.name === "result-file");
      if (!advisory && !token) throw error;
      file =
        token?.kind === "option" && (token.inlineValue || !token.value?.startsWith("-"))
          ? token.value
          : undefined;
    } else if (!advisory && file === undefined) throw error;
    return finishVerify(result, cwd, advisory, file?.trim() ? file : undefined, 2, error);
  }
}

export function main(
  argv: [SynchronousRepositoryCommand, ...string[]],
  cwd?: string,
  cli?: string,
): number;
export function main(argv: string[], cwd?: string, cli?: string): number | Promise<number>;
export function main(
  argv: string[],
  cwd: string = process.cwd(),
  cli: string = fileURLToPath(new URL("./index.ts", import.meta.url)),
): number | Promise<number> {
  const [command, ...rest] = argv;
  const onError = (error: unknown): number => {
    if (
      error instanceof UsageError ||
      (error as { code?: string }).code?.startsWith("ERR_PARSE_ARGS")
    ) {
      const message = (error as Error).message.replaceAll("\r", "\\r").replaceAll("\n", "\\n");
      console.error(`od-harness: ${message}\nRun \`od-harness --help\` for usage.`);
      return 2;
    }
    const name =
      command === "baseline"
        ? `baseline ${rest[0] === "refresh" ? "refresh" : "move"}`
        : command === "hooks"
          ? "hooks report"
          : command;
    if (error instanceof EnvironmentError) {
      const prefix = error instanceof HarnessConfigError ? "od-harness" : `od-harness ${name}`;
      console.error(`${prefix}: ${error.message}`);
      return 2;
    }
    const systemError = systemErrorLine(error);
    if (systemError !== null) {
      console.error(`od-harness ${name}: ${systemError}`);
      return 2;
    }
    console.error(`od-harness: ${(error as Error).stack ?? String(error)}`);
    return 2;
  };
  try {
    const result = command === "verify" ? verify(rest, cwd, cli) : run(command, rest, cwd);
    return typeof result === "number" ? result : result.catch(onError);
  } catch (error) {
    return onError(error);
  }
}
