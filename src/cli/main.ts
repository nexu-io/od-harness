// od-harness CLI. Exit codes: 0 pass, 1 a check failed, 2 usage or environment error.
import { parseArgs } from "node:util";
import { UsageError } from "./git.ts";
import { runRatchet } from "./ratchet.ts";
import { runSize } from "./size.ts";

const HELP = `Usage: od-harness <command> [options]

Commands:
  size [--update | --init]   File size budget: 800 lines for source, 1,500 for tests and CSS.
                             Files frozen in .harness/size-baseline.json may only shrink.
                             --update  tighten the baseline after files shrank (never loosens)
                             --init    create the first baseline (adoption only)
  ratchet --base <ref>       Fail if oxlint-suppressions.json or the size baseline grew
                             relative to <ref>, lists files <ref> does not have, still
                             lists deleted files, or appears outside the adoption change.
                             --suppressions <path>  default: oxlint-suppressions.json
                             --lint-config <path>   default: .oxlintrc.json

Run from the repository root.`;

interface Outcome {
  ok: boolean;
  errors: string[];
  notes: string[];
}

function print(command: string, outcome: Outcome, summary: string): number {
  for (const note of outcome.notes) console.log(`od-harness ${command}: ${note}`);
  if (outcome.ok) {
    console.log(`od-harness ${command}: OK${summary ? ` (${summary})` : ""}`);
    return 0;
  }
  console.error(`od-harness ${command}: FAILED`);
  for (const error of outcome.errors) console.error(`  ${error}`);
  return 1;
}

export function main(argv: string[], cwd: string = process.cwd()): number {
  const [command, ...rest] = argv;
  try {
    if (command === "size") {
      const { values } = parseArgs({
        args: rest,
        options: { update: { type: "boolean" }, init: { type: "boolean" } },
        strict: true,
      });
      if (values.update && values.init) throw new UsageError("use either --update or --init");
      const result = runSize({ cwd, update: values.update ?? false, init: values.init ?? false });
      return print("size", result, `${result.checked} files checked`);
    }
    if (command === "ratchet") {
      const { values } = parseArgs({
        args: rest,
        options: {
          base: { type: "string" },
          suppressions: { type: "string" },
          "lint-config": { type: "string" },
        },
        strict: true,
      });
      const options: Parameters<typeof runRatchet>[0] = { cwd, base: values.base ?? "" };
      if (values.suppressions) options.suppressions = values.suppressions;
      if (values["lint-config"]) options.lintConfig = values["lint-config"];
      return print("ratchet", runRatchet(options), "");
    }
    if (command === undefined || command === "help" || command === "--help" || command === "-h") {
      console.log(HELP);
      return command === undefined ? 2 : 0;
    }
    throw new UsageError(`unknown command "${command}"`);
  } catch (error) {
    if (
      error instanceof UsageError ||
      (error as { code?: string }).code?.startsWith("ERR_PARSE_ARGS")
    ) {
      console.error(`od-harness: ${(error as Error).message}\n\n${HELP}`);
      return 2;
    }
    console.error(`od-harness: ${(error as Error).stack ?? String(error)}`);
    return 2;
  }
}
