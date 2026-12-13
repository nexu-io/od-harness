import { parseArgs } from "node:util";
import { formatOption, outputFormat, type Format } from "./gate-output.ts";
import { UsageError } from "./git.ts";

export type LocalVerifyMode = "quick" | "default";

interface VerifyArgs {
  quick?: boolean;
  evidence?: boolean;
  ci?: boolean;
  base?: string;
  skip?: string;
  "no-slot"?: boolean;
  json?: boolean;
  format?: string;
  help?: boolean;
}

export type VerifyOptions = {
  format: Format;
  evidence?: boolean;
  skipLintScope: boolean;
  noSlot: boolean;
} & ({ mode: "ci"; base: string } | { mode: LocalVerifyMode; base: string | undefined });

export function parseVerifyArgs(args: string[]): VerifyArgs {
  return parseArgs({
    args,
    options: {
      quick: { type: "boolean" },
      evidence: { type: "boolean" },
      ci: { type: "boolean" },
      base: { type: "string" },
      skip: { type: "string" },
      "no-slot": { type: "boolean" },
      json: { type: "boolean" },
      format: formatOption,
      help: { type: "boolean" },
    },
  }).values;
}

export function verifyOptions(values: VerifyArgs): VerifyOptions {
  if (values.evidence && values.ci)
    throw new UsageError("--ci selects evidence through verify.evidence[].ci");
  if (values.quick && values.ci) throw new UsageError("use either --quick or --ci");
  if (values.skip !== undefined && values.skip !== "lint-scope") {
    throw new UsageError("--skip accepts lint-scope");
  }
  const base = values.base;
  if (base?.trim() === "") throw new UsageError("--base needs a value");
  const requested = outputFormat(values.format);
  if (values.json && values.format !== undefined && requested !== "json") {
    throw new UsageError(`--json conflicts with --format ${requested}`);
  }
  const options = {
    format: values.json ? ("json" as const) : requested,
    evidence: values.evidence ?? false,
    skipLintScope: values.skip === "lint-scope",
    noSlot: values["no-slot"] ?? false,
  };
  if (values.ci) {
    if (base === undefined) throw new UsageError("verify --ci requires --base <ref>");
    return { ...options, mode: "ci", base };
  }
  const mode: LocalVerifyMode = values.quick ? "quick" : "default";
  return { ...options, mode, base };
}
