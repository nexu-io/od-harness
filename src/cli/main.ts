// od-harness CLI. Exit codes: 0 pass, 1 a check failed, 2 usage or environment error.
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runAgentsDocs } from "./agents/docs.ts";
import { runAgentsSize } from "./agents/size.ts";
import { runAgentsSync } from "./agents/sync.ts";
import { runBaselineMove } from "./baseline-move.ts";
import { runClones } from "./clones.ts";
import { HarnessConfigError } from "./config.ts";
import { diagnosticMessage } from "./diagnostic.ts";
import { runDoctor } from "./doctor.ts";
import { systemErrorLine } from "./fs-errors.ts";
import { VERSION } from "../plugin/version.ts";
import { print, printGate } from "./gate-output.ts";
import {
  BaseRefError,
  EnvironmentError,
  MOVE_SIMILARITY,
  UsageError,
  requireWorkTree,
} from "./git.ts";
import { runInit } from "./init.ts";
import { lintScopeViolations } from "./lint-scope.ts";
import { runRatchet } from "./ratchet.ts";
import {
  commandDocs,
  finding,
  formatOption,
  guidance,
  outputFormat,
  printJson,
  printOutcome,
} from "./reporter.ts";
import { runSize } from "./size.ts";
import { runUnused } from "./unused.ts";
import { runVerify } from "./verify.ts";

const HELP = `Usage: od-harness <command> [options]

Commands:
  lint-scope                 Reject alternate lint configs, .eslintignore and ignored tracked files.
  size [--update | --init]   File size budget: 800 lines for source, 1,500 for tests and CSS.
                             Files frozen in .harness/size-baseline.json may only shrink.
                             --update  tighten the baseline after files shrank (never loosens)
                             --init    create the first baseline (adoption only)
  ratchet --base <ref>       Fail if oxlint-suppressions.json or the size baseline grew
                             relative to <ref>, lists files <ref> does not have (unless they
                             moved there), still lists deleted files, or appears outside the
                             adoption change.
                             --merge-base <ref>     instead of --base, for local runs: compare
                                                    with \`git merge-base HEAD <ref>\` (for
                                                    example origin/main); skipped with a warning
                                                    when there is none
                             --suppressions <path>  default: oxlint-suppressions.json
                             --lint-config <path>   default: .oxlintrc.json
  clones --base <ref>        Fail on duplicated code (jscpd) that <ref> does not have.
  unused --base <ref>        Fail on unused files, exports and dependencies (knip) that <ref>
                             does not have.
  agents sync [--check]      Update the managed AGENTS.md block and CLAUDE.md stubs.
                             --check  report drift without writing files
  agents docs [--json]       Check references in agent instruction files.
  agents size [--json]       Check expanded agent instruction sizes and AGENTS.md chains.
  verify [--quick | --ci --base <ref>] [--json]  Run the repository checks together.
  baseline move <from> <to>  After moving files (git mv, staged), move their entries in both
                             baselines to the new paths. Each new file must be a rename git
                             sees (git diff -M${MOVE_SIMILARITY}% -l0), as ratchet requires.
                             --suppressions <path>  default: oxlint-suppressions.json
                             --base <ref>           check the move against <ref>; default HEAD
                                                    (a pre-check: ratchet decides)
  init [--check]             Generate repository agent configuration or check it without writing.
  doctor                     Check the installed harness version and Codex hook trust.

Options:
  --format text|json         Output format (default: text).
  --version                  Print the version of od-harness.
  --help                     Print this help.

Run from the repository root.`;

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
type SynchronousRepositoryCommand = Exclude<(typeof REPOSITORY_COMMANDS)[number], "doctor">;

function run(
  command: string | undefined,
  rest: string[],
  cwd: string,
  cli: string,
): number | Promise<number> {
  if (command === "--version" || command === "-v") {
    console.log(VERSION);
    return 0;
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
      const { values } = parseArgs({ args, options: { json: { type: "boolean" } }, strict: true });
      const result = sub === "docs" ? runAgentsDocs({ cwd }) : runAgentsSize({ cwd });
      if (values.json) {
        console.log(JSON.stringify(result.findings));
        return result.ok ? 0 : 1;
      }
      const errors = result.findings.map(
        ({ file, line, target, message, fix }) =>
          `${file}:${line}: ${target}: ${message} Fix: ${fix}`,
      );
      return printOutcome(
        `agents ${sub}`,
        { ...result, errors, notes: [] },
        `${result.checked} files checked`,
        "text",
      );
    }
    if (sub !== "sync") throw new UsageError(`unknown agents command "${sub ?? ""}"`);
    const { values } = parseArgs({ args, options: { check: { type: "boolean" } }, strict: true });
    const result = runAgentsSync({ cwd, check: values.check ?? false });
    return printOutcome(
      "agents sync",
      { ...result, findings: [] },
      `${result.bytes} B managed block`,
      "text",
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
    parseArgs({ args: rest, strict: true });
    return runDoctor(cwd).then((result) => print(command, result, ""));
  }
  if (command === "verify") {
    const { values } = parseArgs({
      args: rest,
      options: {
        quick: { type: "boolean" },
        ci: { type: "boolean" },
        base: { type: "string" },
        skip: { type: "string" },
        json: { type: "boolean" },
        format: formatOption,
        help: { type: "boolean" },
      },
    });
    if (values.help) {
      console.log(
        "Usage: od-harness verify [--quick | --ci --base <ref>] [--base <ref>] [--skip lint-scope] [--json | --format text|json]",
      );
      return 0;
    }
    requireWorkTree(cwd);
    if (values.quick && values.ci) throw new UsageError("use either --quick or --ci");
    if (values.skip !== undefined && values.skip !== "lint-scope") {
      throw new UsageError("--skip accepts lint-scope");
    }
    const skipLintScope = values.skip === "lint-scope";
    const base = values.base === undefined ? undefined : nonEmpty("--base", values.base);
    const format = outputFormat(values.format, values.json);
    if (values.ci) {
      if (base === undefined) throw new UsageError("verify --ci requires --base <ref>");
      return runVerify({ cwd, cli, mode: "ci", base, format, skipLintScope });
    }
    return runVerify({
      cwd,
      cli,
      mode: values.quick ? "quick" : "default",
      base,
      format,
      skipLintScope,
    });
  }
  if (command === "size") {
    const { values } = parseArgs({
      args: rest,
      options: { update: { type: "boolean" }, init: { type: "boolean" }, format: formatOption },
      strict: true,
    });
    if (values.update && values.init) throw new UsageError("use either --update or --init");
    const format = outputFormat(values.format);
    const result = runSize({ cwd, update: values.update ?? false, init: values.init ?? false });
    return printOutcome("size", result, `${result.checked} files checked`, format);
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
    const result = runRatchet(options);
    if (result.skipped !== undefined) {
      const note = `skipped: ${result.skipped}.`;
      if (format === "json") {
        printJson({
          command: "ratchet",
          ok: true,
          exitCode: 0,
          summary: "",
          notes: [note],
          findings: [],
          skipped: result.skipped,
        });
      } else {
        console.warn(`od-harness ratchet: ${note}`);
      }
      return 0;
    }
    return printOutcome("ratchet", result, "", format);
  }
  if (command === "clones" || command === "unused") {
    const { values } = parseArgs({
      args: rest,
      options: { base: { type: "string" }, format: formatOption },
    });
    const format = outputFormat(values.format);
    const runner = command === "clones" ? runClones : runUnused;
    const result = runner({ cwd, base: values.base ?? "" });
    return printOutcome(command, result, result.summary, format);
  }
  if (command === "baseline") {
    const [sub, ...args] = rest;
    if (sub !== "move") throw new UsageError(`unknown baseline command "${sub ?? ""}"`);
    const { values, positionals } = parseArgs({
      args,
      options: { suppressions: { type: "string" }, base: { type: "string" }, format: formatOption },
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
    const format = outputFormat(values.format);
    return printOutcome("baseline move", runBaselineMove(options), "", format);
  }
  if (command === undefined || command === "help" || command === "--help" || command === "-h") {
    console.log(HELP);
    return command === undefined ? 2 : 0;
  }
  throw new UsageError(`unknown command "${command}"`);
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
  const outputCommand = command === "baseline" && rest[0] === "move" ? "baseline move" : command;
  const onError = (error: unknown): number => {
    if (
      outputCommand &&
      command !== "agents" &&
      command !== "lint-scope" &&
      jsonRequested(rest, command === "verify")
    ) {
      return printError(outputCommand, error);
    }
    if (
      error instanceof UsageError ||
      (error as { code?: string }).code?.startsWith("ERR_PARSE_ARGS")
    ) {
      console.error(`od-harness: ${(error as Error).message}\n\n${HELP}`);
      return 2;
    }
    const name = command === "baseline" ? "baseline move" : command;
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
    const result = run(command, rest, cwd, cli);
    return typeof result === "number" ? result : result.catch(onError);
  } catch (error) {
    return onError(error);
  }
}

function jsonRequested(args: string[], hasAlias: boolean): boolean {
  const end = args.indexOf("--");
  const length = end === -1 ? args.length : end;
  let format: string | undefined;
  for (let i = 0; i < length; i++) {
    const arg = args[i];
    if (hasAlias && arg === "--json") return true;
    if (arg === "--format") {
      format = args[++i];
    } else if (arg?.startsWith("--format=")) {
      format = arg.slice("--format=".length);
    } else if (
      arg === "--base" ||
      arg === "--merge-base" ||
      (hasAlias && arg === "--skip") ||
      arg === "--suppressions" ||
      arg === "--lint-config"
    ) {
      i++;
    }
  }
  return format === "json";
}

function printError(command: string, error: unknown): number {
  const text = error instanceof Error ? error.message : String(error);
  const parts = guidance(text);
  const fix =
    error instanceof BaseRefError
      ? "Fetch the base commit or use --base with an available ref."
      : `Correct the reported configuration or invocation and rerun od-harness ${command}.`;
  const findings = [
    finding({
      ruleId: `${command.replaceAll(" ", "-")}/setup`,
      message: text,
      fix: parts.get("Fix") ?? fix,
      docs: commandDocs(command),
    }),
  ];
  if (command === "verify") {
    printJson({
      command,
      ok: false,
      exitCode: 2,
      mode: null,
      base: null,
      changedFiles: [],
      durationMs: 0,
      checks: [{ id: "setup", status: "error", durationMs: 0, findings, notes: [] }],
    });
  } else {
    printJson({ command, ok: false, exitCode: 2, summary: "", notes: [], findings });
  }
  return 2;
}
