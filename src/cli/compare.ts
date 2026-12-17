import { readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import type { VerifyReport } from "./diagnostic.ts";
import {
  comparisonBase,
  EnvironmentError,
  renamesSince,
  repositoryPrefix,
  requireWorkTree,
  resolveRef,
  UsageError,
} from "./git.ts";
import { lintGrowth } from "./lint-growth.ts";

function readReport(cwd: string, file: string): unknown {
  const text = readFileSync(path.resolve(cwd, file), "utf8");
  try {
    return JSON.parse(text);
  } catch {
    throw new EnvironmentError(`Invalid JSON in ${JSON.stringify(file)}.`);
  }
}

function shadow(input: unknown, base: string, blocked: boolean) {
  const report = input as VerifyReport;
  if (
    report?.base !== base ||
    !Array.isArray(report.checks) ||
    !report.checks.every(
      (check) =>
        typeof check?.id === "string" &&
        check.id.trim() &&
        ["passed", "skipped", "failed"].includes(check.status) &&
        Array.isArray(check.diagnostics) &&
        check.diagnostics.every(
          (row) => typeof row?.kind === "string" && typeof row.file === "string",
        ),
    )
  ) {
    throw new EnvironmentError(
      "Expected verify JSON for the same merge base with completed checks.",
    );
  }
  const failed = report.checks.filter((check) => check.status === "failed");
  if (report.exitCode !== (failed.length ? 1 : 0)) {
    throw new EnvironmentError("Inconsistent verify exit code and checks.");
  }
  const failedChecks = failed.map((check) => check.id);
  const retained = failedChecks.filter((id) => id !== "lint");
  if (blocked) retained.push("lint");
  return {
    verify: {
      blocked: failedChecks.length > 0,
      failedChecks,
      diagnostics: failed.flatMap((check) =>
        check.diagnostics
          .filter((row) => row.severity !== "notice")
          .map(({ file, rule, kind, line }) => ({ file, rule, kind, line })),
      ),
    },
    withIncrementalLint: { blocked: retained.length > 0, failedChecks: retained },
  };
}

export function runCompare(args: string[], cwd: string): number {
  const { values } = parseArgs({
    args,
    options: {
      base: { type: "string" },
      "base-report": { type: "string" },
      "head-report": { type: "string" },
      "side-by-side": { type: "string" },
    },
  });
  const { base: ref, "base-report": before, "head-report": after, "side-by-side": verify } = values;
  if (!ref?.trim() || !before?.trim() || !after?.trim() || verify?.trim() === "") {
    throw new UsageError(
      "compare requires --base <ref> --base-report <file> --head-report <file> [--side-by-side <verify.json>]",
    );
  }
  requireWorkTree(cwd);
  if (repositoryPrefix(cwd)) throw new UsageError("Run compare from the repository root.");
  const head = resolveRef(cwd, "HEAD");
  const base = comparisonBase(cwd, ref);
  const growth = lintGrowth(
    readReport(cwd, before),
    readReport(cwd, after),
    renamesSince(cwd, base, head),
  );
  const blocked = growth.length > 0;
  const comparison = verify ? shadow(readReport(cwd, verify), base, blocked) : {};
  if (head !== resolveRef(cwd, "HEAD"))
    throw new EnvironmentError("HEAD changed during comparison.");
  console.log(JSON.stringify({ base, head, incremental: { blocked, growth }, ...comparison }));
  return blocked && !verify ? 1 : 0;
}
