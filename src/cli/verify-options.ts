import { parseArgs } from "node:util";
import { formatOption, outputFormat, type Format } from "./gate-output.ts";
import { UsageError } from "./git.ts";

export type LocalVerifyMode = "quick" | "default";

interface VerifyArgs {
  quick?: boolean;
  evidence?: boolean;
  ci?: boolean;
  advisory?: boolean;
  "result-file"?: string;
  "strict-checks"?: boolean;
  "require-checks"?: string[];
  base?: string;
  "base-sha"?: string;
  skip?: string;
  "baseline-slack"?: string;
  "no-slot"?: boolean;
  json?: boolean;
  format?: string;
  help?: boolean;
}

export type VerifyOptions = {
  format: Format;
  evidence?: boolean;
  skipLintScope: boolean;
  strictChecks?: boolean;
  requireChecks?: string[];
  baselineSlack?: "warn" | "error";
  noSlot: boolean;
} & (
  | { mode: "ci"; base: string; exact: boolean }
  | { mode: LocalVerifyMode; base: string | undefined }
);

const verifyArgOptions = {
  quick: { type: "boolean" },
  evidence: { type: "boolean" },
  ci: { type: "boolean" },
  advisory: { type: "boolean" },
  "result-file": { type: "string" },
  "strict-checks": { type: "boolean" },
  "require-checks": { type: "string", multiple: true },
  base: { type: "string" },
  "base-sha": { type: "string" },
  skip: { type: "string" },
  "baseline-slack": { type: "string" },
  "no-slot": { type: "boolean" },
  json: { type: "boolean" },
  format: formatOption,
  help: { type: "boolean" },
} as const;

export function parseVerifyArgs(args: string[]): VerifyArgs {
  return parseArgs({ args, options: verifyArgOptions }).values;
}

// On parse errors, recover only explicit output options, never positionals or option values.
export function recoverVerifyOutput(
  args: string[],
): { advisory: boolean; file: string | undefined } | undefined {
  // Loose parsing can consume the terminator as a missing string option's value.
  const separator = args.indexOf("--");
  const { tokens } = parseArgs({
    args: separator === -1 ? args : args.slice(0, separator),
    options: verifyArgOptions,
    strict: false,
    tokens: true,
  });
  const advisory = tokens.some((t) => t.kind === "option" && t.name === "advisory");
  const token = tokens.findLast((t) => t.kind === "option" && t.name === "result-file");
  if (!advisory && !token) return undefined;
  // A following flag is not a path unless explicitly supplied with "=".
  const file =
    token?.kind === "option" && (token.inlineValue || !token.value?.startsWith("-"))
      ? token.value
      : undefined;
  return { advisory, file };
}

export function verifyOptions(values: VerifyArgs): VerifyOptions {
  if (values.evidence && values.ci)
    throw new UsageError("--ci selects evidence through verify.evidence[].ci");
  if (values.quick && values.ci) throw new UsageError("use either --quick or --ci");
  if (values.skip !== undefined && values.skip !== "lint-scope") {
    throw new UsageError("--skip accepts lint-scope");
  }
  const slack = values["baseline-slack"];
  if (slack !== undefined && (!values.ci || (slack !== "warn" && slack !== "error")))
    throw new UsageError("use --baseline-slack warn|error with --ci");
  const exact = values["base-sha"] !== undefined;
  if (exact && !values.ci) throw new UsageError("--base-sha requires --ci");
  if (exact && values.base !== undefined)
    throw new UsageError("use --base or --base-sha, not both");
  const base = values["base-sha"] ?? values.base;
  if (base?.trim() === "") throw new UsageError(`${exact ? "--base-sha" : "--base"} needs a value`);
  const requested = outputFormat(values.format);
  if (values.json && values.format !== undefined && requested !== "json") {
    throw new UsageError(`--json conflicts with --format ${requested}`);
  }
  if (values.advisory && !values.ci) throw new UsageError("--advisory requires --ci");
  if (values["result-file"] !== undefined) {
    if (!values.ci) throw new UsageError("--result-file requires --ci");
    if (!values["result-file"].trim()) throw new UsageError("--result-file needs a value");
  }
  const strictChecks = Boolean(values["strict-checks"] || values.advisory || values["result-file"]);
  if (strictChecks && !values.ci) throw new UsageError("--strict-checks requires --ci");
  if (values["require-checks"] && !strictChecks)
    throw new UsageError("--require-checks requires --strict-checks, --advisory or --result-file");
  const requireChecks =
    values["require-checks"]?.flatMap((list) => list.split(",").map((id) => id.trim())) ?? [];
  if (requireChecks.includes("")) throw new UsageError("--require-checks contains an empty ID");
  const options = {
    strictChecks,
    requireChecks,
    format: values.json ? ("json" as const) : requested,
    evidence: values.evidence ?? false,
    skipLintScope: values.skip === "lint-scope",
    noSlot: values["no-slot"] ?? false,
  };
  if (values.ci) {
    if (base === undefined)
      throw new UsageError("verify --ci requires --base <ref> or --base-sha <sha>");
    return { ...options, mode: "ci", base, exact, ...(slack && { baselineSlack: slack }) };
  }
  const mode: LocalVerifyMode = values.quick ? "quick" : "default";
  return { ...options, mode, base };
}
