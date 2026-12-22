import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { presets } from "../config.ts";
import {
  ensureProjectPath,
  parseProjectJson,
  projectRoot,
  readProjectFile,
} from "./agent-project.ts";
import { HARNESS_CONFIG } from "./config.ts";
import type { TextOutcome } from "./diagnostic.ts";
import { versions as gateToolVersions } from "./gate-tools.ts";
import { EnvironmentError, UsageError, listFilesAt, showFile } from "./git.ts";
import { harnessVersion } from "./ratchet.ts";
import { verifyBase } from "./verify-config.ts";
import { oxlintBin } from "./lint-config.ts";
import { parseSuppressions, SUPPRESSIONS, totals } from "./suppressions.ts";

const LINT_CONFIG = ".oxlintrc.json";
const WORKFLOW = ".github/workflows/harness-advice.yml";
// Review every release. A patch may keep the pin if gates.yml, scripts/check-harness-source.ts,
// scripts/check-harness-bin.ts, src/cli/git.ts and src/cli/child-env.ts are byte-identical
// between the pin and the reviewed main commit (see README).
const ADVISORY_GATES_REF = "9706ac357451eeba0811d9f1cfc9c655b4a47aac";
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

function presetPaths(names: string[]): string[] {
  return [...new Set(["base", ...names])].map((name) => {
    if (!Object.hasOwn(presets, name)) {
      throw new UsageError(
        `unknown preset "${name}" (expected ${Object.keys(presets).join(", ")})`,
      );
    }
    return presets[name as keyof typeof presets];
  });
}

function lintConfig(paths: string[]): string {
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

function checkBackend(root: string): void {
  const file = "node_modules/oxlint-tsgolint/package.json";
  const version = "7.0.2009";
  const error = new EnvironmentError(
    `Install oxlint-tsgolint@${version} including its platform binary before adopting type-aware. Nothing written.`,
  );
  let pkg;
  try {
    const text = readProjectFile(root, file);
    pkg = text && parseProjectJson(text, file);
  } catch (cause) {
    if (cause instanceof UsageError) throw error;
    throw cause;
  }
  if (!pkg || pkg.name !== "oxlint-tsgolint" || pkg.version !== version) throw error;
  const entry = path.join(root, "node_modules/oxlint-tsgolint/bin/tsgolint.js");
  if (!existsSync(entry)) throw error;
  try {
    const native = `@oxlint-tsgolint/${process.platform}-${process.arch}/tsgolint`;
    createRequire(realpathSync(entry)).resolve(
      process.platform === "win32" ? native + ".exe" : native,
    );
  } catch {
    throw error;
  }
}

function canCreateBaseline(root: string, ref: string | undefined): boolean {
  const commit = verifyBase(root, ref, undefined);
  const files = listFilesAt(root, commit);
  if (files.has(SUPPRESSIONS)) {
    throw new EnvironmentError(
      `Restore the existing ${SUPPRESSIONS} from ${commit} before adopting.`,
    );
  }
  const manifest = showFile(root, commit, "package.json");
  if (manifest === null && files.has("package.json")) {
    throw new EnvironmentError(`Cannot read package.json at ${commit}.`);
  }
  if (harnessVersion(readProjectFile(root, "package.json") ?? null, "package.json") === null) {
    throw new EnvironmentError(
      "Add @opendesignai/harness to dependencies or devDependencies before adopting.",
    );
  }
  return harnessVersion(manifest, `package.json@${commit}`) === null;
}

export function runAdopt(cwd: string, names: string[], ref?: string): TextOutcome {
  const root = projectRoot(cwd);
  const paths = presetPaths(names);
  const lint = lintConfig(paths);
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
  const missingBaseline = ensureProjectPath(root, SUPPRESSIONS) === undefined;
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

  for (const file of paths) {
    if (!existsSync(path.join(root, file)))
      throw new EnvironmentError(`Missing preset ${file}. Reinstall the harness. Nothing written.`);
  }
  if (names.includes("type-aware")) checkBackend(root);
  const createBaseline = missingBaseline && canCreateBaseline(root, ref);
  const checkOnly = missingBaseline && !createBaseline;
  const wroteLint = missingBaseline && missing.delete(LINT_CONFIG);
  if (wroteLint) write(LINT_CONFIG, lint);

  try {
    if (checkOnly) {
      const result = spawnSync(process.execPath, [bin, "-c", LINT_CONFIG, "--deny-warnings"], {
        cwd: root,
        stdio: "inherit",
      });
      if (result.status !== 0) {
        throw new EnvironmentError(
          "The base already depends on the harness without a baseline. If Oxlint found no files to lint, check paths and ignore patterns. Fix any reported violations and rerun adopt. Ratchet forbids a new baseline on upgrade.",
        );
      }
      notes.push("No baseline created. The base already depends on the harness without one.");
    } else {
      if (createBaseline) baseline(root, bin);
      const entries = parseSuppressions(
        readFileSync(path.join(root, SUPPRESSIONS), "utf8"),
        SUPPRESSIONS,
      );
      const count = [...totals(entries).values()].reduce((sum, n) => sum + n, 0);
      notes.push(
        `${createBaseline ? "Wrote" : "Kept"} ${SUPPRESSIONS} (${count} ${count === 1 ? "violation" : "violations"})`,
      );
    }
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
    "Review directory exemptions for i18n, generated and vendored code in .oxlintrc.json and .harness/config.json." +
      (checkOnly ? "" : " Prune stale entries with oxlint --prune-suppressions."),
    `Install jscpd@${gateToolVersions.jscpd} before enabling verify.clones and knip@${gateToolVersions.knip} before enabling verify.unused.`,
    "Check verify.base, .node-version and the lockfile. Keep harness-advice optional in branch rules.",
    "No agent hooks installed. Skip init --check unless you configure agents and CODEOWNERS.",
  );
  return { ok: true, notes, errors: [] };
}
