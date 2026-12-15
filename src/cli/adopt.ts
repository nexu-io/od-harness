import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { presets } from "../config.ts";
import { ensureProjectPath, projectRoot, readProjectFile } from "./agent-project.ts";
import { HARNESS_CONFIG } from "./config.ts";
import type { TextOutcome } from "./diagnostic.ts";
import { EnvironmentError, UsageError } from "./git.ts";
import { oxlintBin } from "./lint-config.ts";
import { parseSuppressions, SUPPRESSIONS, totals } from "./suppressions.ts";

const LINT_CONFIG = ".oxlintrc.json";
const WORKFLOW = ".github/workflows/harness-advice.yml";
const advice = `name: Harness advice

on:
  pull_request:

permissions:
  contents: read

jobs:
  harness-advice:
    uses: nexu-io/od-harness/.github/workflows/gates.yml@79d20e295f4e9a01872560cb72340c6de513ef2b
    with:
      use-verify: true
      advisory: true
`;

function json(value: unknown): string {
  return JSON.stringify(value, null, 2) + "\n";
}

function lintConfig(names: string[]): string {
  const paths = [...new Set(["base", ...names])].map((name) => {
    if (!Object.hasOwn(presets, name)) {
      throw new UsageError(
        `unknown preset "${name}" (expected ${Object.keys(presets).join(", ")})`,
      );
    }
    return presets[name as keyof typeof presets];
  });
  return json({
    $schema: "./node_modules/oxlint/configuration_schema.json",
    extends: paths,
    ignorePatterns: ["**/node_modules/**", "**/dist/**", "**/build/**", "**/vendor/**"],
  });
}

function baseline(root: string, bin: string): void {
  // Leave diagnostics that Oxlint cannot suppress (including unused directives) visible.
  const result = spawnSync(process.execPath, [bin, "-c", LINT_CONFIG, "--suppress-all"], {
    cwd: root,
    stdio: "inherit",
  });
  if (result.status !== 0 || ensureProjectPath(root, SUPPRESSIONS) === undefined) {
    throw new EnvironmentError(
      `Oxlint could not generate ${SUPPRESSIONS}. Check dependencies and ${LINT_CONFIG}, then rerun adopt.`,
    );
  }
}

export function runAdopt(cwd: string, names: string[]): TextOutcome {
  const root = projectRoot(cwd);
  const lint = lintConfig(names);
  const files = new Map([
    [LINT_CONFIG, lint],
    [
      HARNESS_CONFIG,
      json({
        size: { ignore: [] },
        verify: {
          base: "origin/main",
          lint: true,
          size: true,
          ratchet: true,
          clones: false,
          unused: false,
        },
      }),
    ],
    [WORKFLOW, advice],
  ]);
  // Check all destinations before writing. Never replace a customized config or refresh debt.
  const missing = new Set<string>();
  for (const [file, content] of files) {
    if (ensureProjectPath(root, file) === undefined) missing.add(file);
    else if (readProjectFile(root, file)?.replaceAll("\r\n", "\n") !== content) {
      throw new EnvironmentError(
        `${file} already exists with different content. Nothing written. Review docs/adopting.md for manual setup.`,
      );
    }
  }
  const createBaseline = ensureProjectPath(root, SUPPRESSIONS) === undefined;
  const notes: string[] = [];
  const write = (file: string, content: string): void => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content, { flag: "wx" });
    notes.push(`Wrote ${file}`);
  };
  if (createBaseline) {
    const bin = oxlintBin(root);
    if (!bin || !existsSync(path.join(root, presets.base))) {
      throw new EnvironmentError(
        "Install @opendesignai/harness and oxlint in the repository root before running adopt.",
      );
    }

    if (missing.delete(LINT_CONFIG)) write(LINT_CONFIG, lint);
    baseline(root, bin);
  }
  const entries = parseSuppressions(
    readFileSync(path.join(root, SUPPRESSIONS), "utf8"),
    SUPPRESSIONS,
  );
  const count = [...totals(entries).values()].reduce((sum, n) => sum + n, 0);
  notes.push(`${createBaseline ? "Wrote" : "Kept"} ${SUPPRESSIONS} (${count} violations)`);
  for (const [file, content] of files) {
    if (missing.has(file)) write(file, content);
  }
  notes.push(
    "Review unused and blanket disable comments, remove them and rerun oxlint.",
    "Review directory exemptions for i18n, generated and vendored code in .oxlintrc.json and .harness/config.json. Prune stale entries with oxlint --prune-suppressions.",
    "Check verify.base, .node-version and the lockfile. Keep harness-advice optional in branch rules.",
    "No agent hooks installed. Skip init --check unless you configure agents and CODEOWNERS.",
  );
  return { ok: true, notes, errors: [] };
}
