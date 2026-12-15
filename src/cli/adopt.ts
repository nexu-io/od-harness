import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { presets } from "../config.ts";
import { ensureProjectPath, projectRoot, readProjectFile } from "./agent-project.ts";
import { HARNESS_CONFIG } from "./config.ts";
import type { TextOutcome } from "./diagnostic.ts";
import { versions as gateToolVersions } from "./gate-tools.ts";
import { EnvironmentError, UsageError } from "./git.ts";
import { oxlintBin } from "./lint-config.ts";
import { parseSuppressions, SUPPRESSIONS, type Suppressions, totals } from "./suppressions.ts";

const LINT_CONFIG = ".oxlintrc.json";
const WORKFLOW = ".github/workflows/harness-advice.yml";
// Update on every release to the reviewed main commit used for release preparation.
const ADVISORY_GATES_REF = "8774169dca2aef8ce63a902f3510afcee5a930da";
const advice = `name: Harness advice

on:
  pull_request:

permissions:
  contents: read

jobs:
  harness-advice:
    uses: nexu-io/od-harness/.github/workflows/gates.yml@${ADVISORY_GATES_REF}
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
      `Oxlint could not generate ${SUPPRESSIONS}. Check dependencies and make sure there are files to lint, then rerun adopt.`,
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
  const bin = oxlintBin(root);
  if (!bin || !existsSync(path.join(root, presets.base))) {
    throw new EnvironmentError(
      "Install @opendesignai/harness and oxlint in the repository root before running adopt.",
    );
  }

  const wroteLint = createBaseline && missing.delete(LINT_CONFIG);
  if (wroteLint) write(LINT_CONFIG, lint);
  let entries: Suppressions;
  try {
    if (createBaseline) baseline(root, bin);
    entries = parseSuppressions(readFileSync(path.join(root, SUPPRESSIONS), "utf8"), SUPPRESSIONS);
  } catch (error) {
    // A retry may select different presets. Keep existing files and edits made during lint.
    if (wroteLint && readProjectFile(root, LINT_CONFIG) === lint) {
      unlinkSync(path.join(root, LINT_CONFIG));
    }
    if (createBaseline && existsSync(path.join(root, SUPPRESSIONS))) {
      throw new EnvironmentError(
        `${error instanceof Error ? error.message : String(error)} Review the incomplete ${SUPPRESSIONS} before retrying. Adopt preserves existing baselines.`,
      );
    }
    throw error;
  }
  const count = [...totals(entries).values()].reduce((sum, n) => sum + n, 0);
  notes.push(
    `${createBaseline ? "Wrote" : "Kept"} ${SUPPRESSIONS} (${count} ${count === 1 ? "violation" : "violations"})`,
  );
  for (const [file, content] of files) {
    if (missing.has(file)) write(file, content);
  }
  if (names.includes("platform-boundary")) {
    notes.push(
      "Configure shell and product paths for od/no-shell-imports-product in .oxlintrc.json.",
    );
  }
  notes.push(
    "Review unused and blanket disable comments, remove them and rerun oxlint.",
    "Review directory exemptions for i18n, generated and vendored code in .oxlintrc.json and .harness/config.json. Prune stale entries with oxlint --prune-suppressions.",
    `Install jscpd@${gateToolVersions.jscpd} before enabling verify.clones and knip@${gateToolVersions.knip} before enabling verify.unused.`,
    "Check verify.base, .node-version and the lockfile. Keep harness-advice optional in branch rules.",
    "No agent hooks installed. Skip init --check unless you configure agents and CODEOWNERS.",
  );
  return { ok: true, notes, errors: [] };
}
