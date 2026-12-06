// od-harness CLI. Exit codes: 0 pass, 1 a check failed, 2 usage or environment error.
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { agentDiagnostics, runAgentsDocs } from "./agents/docs.ts";
import { runAgentsSize } from "./agents/size.ts";
import { runAgentsSync } from "./agents/sync.ts";
import { runBaselineMove } from "./baseline-move.ts";
import { runClones } from "./clones.ts";
import { runComments } from "./comments.ts";
import { HarnessConfigError } from "./config.ts";
import { diagnosticMessage } from "./diagnostic.ts";
import { runDoctor } from "./doctor.ts";
import { systemErrorLine } from "./fs-errors.ts";
import { VERSION } from "../plugin/version.ts";
import { formatOption, outputFormat, print, printGate } from "./gate-output.ts";
import { EnvironmentError, MOVE_SIMILARITY, UsageError, requireWorkTree } from "./git.ts";
import { HOOKS_REPORT_USAGE, runHooksReport } from "./hooks-report.ts";
import { runInit } from "./init.ts";
import { lintScopeViolations } from "./lint-scope.ts";
import { runRatchet } from "./ratchet.ts";
import { runSize } from "./size.ts";
import { runUnused } from "./unused.ts";
import { runVerify } from "./verify.ts";

function help(includeVerify: boolean): string {
  return `Usage: od-harness <command> [options]

Commands:
  lint-scope                 Reject alternate lint configs, .eslintignore and ignored tracked files.
  size [--base <ref>]        File size budget: 800 lines for source, 1,500 for tests and CSS.
                             Over-budget files may only shrink relative to the comparison commit.
                             --merge-base <ref>     compare from the branch point (local default)
                             --update, --init       deprecated aliases for a read-only check
  ratchet --base <ref>       Fail if oxlint-suppressions.json grew
                             relative to <ref>, lists files <ref> does not have (unless they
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
  agents sync [--check]      Update the managed AGENTS.md block and CLAUDE.md stubs.
                             --check  report drift without writing files
  agents docs [--json]       Check references in agent instruction files.
  agents size [--json]       Check expanded agent instruction sizes and AGENTS.md chains.
${includeVerify ? "  verify [--quick | --ci]    Run the repository checks together. CI requires --base <ref>.\n                             --no-slot  bypass host verification slots\n" : ""}  baseline move <from> <to>  After moving files (git mv, staged), move their lint suppression
                             entries to the new paths. Each new file must be a rename git
                             sees (git diff -M${MOVE_SIMILARITY}% -l0), as ratchet requires.
                             --suppressions <path>  default: oxlint-suppressions.json
                             --base <ref>           check the move against <ref>; default HEAD
                                                    (a pre-check: ratchet decides)
  init [--check]             Generate repository agent configuration or check it without writing.
  doctor                     Check the installed harness version and Codex hook trust.
  hooks report [--days N]    Summarize local hook decisions (--format text|json).

Options:
  --format text|json|github   Diagnostic output for lint-scope, size, ratchet, clones, unused, comments,
                             ${includeVerify ? "agents docs, agents size and verify" : "agents docs and agents size"} (default: text).
  --json                     Print the legacy findings array for agents docs or agents size.
                             Use either --json or --format.
  --version                  Print the version of od-harness.
  --help                     Print this help.

Run from the repository root.`;
}

const VERIFY_USAGE =
  "Usage: od-harness verify [--quick | --ci] [--base <ref>] [--skip lint-scope] [--no-slot] [--json | --format text|json|github]";

/** An option's value, which must not be empty. */
function nonEmpty(option: string, value: string): string {
  if (value.trim() === "") throw new UsageError(`${option} needs a value`);
  return value;
}

/** The commands that read the repository: they run inside a git work tree only. */
const REPOSITORY_COMMANDS = [
  "lint-scope",
  "size",
  "ratchet",
  "clones",
  "unused",
  "baseline",
  "agents",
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
  if (command === "hooks") {
    const [sub, ...args] = rest;
    if (sub !== "report") throw new UsageError(`unknown hooks command "${sub ?? ""}"`);
    return runHooksReport(args);
  }
  if (REPOSITORY_COMMANDS.some((candidate) => candidate === command)) requireWorkTree(cwd);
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
  if (command === "init") {
    const { values } = parseArgs({
      args: rest,
      options: { check: { type: "boolean" } },
      strict: true,
    });
    return print(command, runInit(cwd, values.check ?? false), "");
  }
  if (command === "doctor") {
    parseArgs({ args: rest, strict: true });
    return runDoctor(cwd).then((result) => print(command, result, ""));
  }
  if (command === "size") {
    const { values } = parseArgs({
      args: rest,
      options: {
        base: { type: "string" },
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
      base: values.base === undefined ? undefined : nonEmpty("--base", values.base),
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
        "merge-base": { type: "string" },
        suppressions: { type: "string" },
        "lint-config": { type: "string" },
        format: formatOption,
      },
      strict: true,
    });
    const options: Parameters<typeof runRatchet>[0] = { cwd };
    if (values.base !== undefined) options.base = nonEmpty("--base", values.base);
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
  if (command === "baseline") {
    const [sub, ...args] = rest;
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
    return print("baseline move", runBaselineMove(options), "");
  }
  if (command === undefined || command === "help" || command === "--help" || command === "-h") {
    console.log(help(true));
    return command === undefined ? 2 : 0;
  }
  throw new UsageError(`unknown command "${command}"`);
}

function verify(rest: string[], cwd: string, cli: string): number | Promise<number> {
  const { values } = parseArgs({
    args: rest,
    options: {
      quick: { type: "boolean" },
      ci: { type: "boolean" },
      base: { type: "string" },
      skip: { type: "string" },
      "no-slot": { type: "boolean" },
      json: { type: "boolean" },
      format: formatOption,
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(VERIFY_USAGE);
    return 0;
  }
  requireWorkTree(cwd);
  if (values.quick && values.ci) throw new UsageError("use either --quick or --ci");
  if (values.skip !== undefined && values.skip !== "lint-scope") {
    throw new UsageError("--skip accepts lint-scope");
  }
  const skipLintScope = values.skip === "lint-scope";
  const base = values.base === undefined ? undefined : nonEmpty("--base", values.base);
  const requested = outputFormat(values.format);
  if (values.json && values.format !== undefined && requested !== "json") {
    throw new UsageError(`--json conflicts with --format ${requested}`);
  }
  const format = values.json ? "json" : requested;
  const options = { cwd, cli, format, skipLintScope, noSlot: values["no-slot"] ?? false };
  if (values.ci) {
    if (base === undefined) throw new UsageError("verify --ci requires --base <ref>");
    return runVerify({ ...options, mode: "ci", base });
  }
  return runVerify({ ...options, mode: values.quick ? "quick" : "default", base });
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
      console.error(
        `od-harness: ${(error as Error).message}\n\n${command === "verify" ? VERIFY_USAGE : command === "hooks" ? HOOKS_REPORT_USAGE : help(false)}`,
      );
      return 2;
    }
    const name =
      command === "baseline" ? "baseline move" : command === "hooks" ? "hooks report" : command;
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
