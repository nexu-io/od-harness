// Hit comparison, required before every Oxlint upgrade (docs/decisions/0001-oxlint.md): on real
// code, ESLint and Oxlint must report the same lines for every exported od/* rule.
// ESLint runs the plugin from src/ with typescript-eslint's parser; Oxlint runs the
// published presets, which load dist/ (run `pnpm build` first). Hits are compared per rule as
// multisets of file:line. Each snapshot's lint scope is exported to .trial/hit-compare/<repo>
// (the snapshot is only read). Exit 1 when any rule differs.
// Run:  node scripts/hit-compare.ts <snapshot-dir> [<snapshot-dir> ...]
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import tsParser from "@od-harness/ts-eslint-parser";
import { ESLint, type Linter } from "eslint";
import plugin from "../src/plugin/index.ts";
import { type Diagnostic, PARSE_OR_CONFIG_ERROR, ruleOf } from "./lib/oxlint-diagnostics.ts";
import { CONSUMER_RULES, exportSnapshot, snapshotArgs } from "./lib/snapshot.ts";

const RULES = Object.keys(plugin.rules)
  .map((name) => `od/${name}`)
  .toSorted();
const PRESETS = ["base", "platform-boundary", "product"];

const root = path.resolve(import.meta.dirname, "..");
const out = path.join(root, ".trial/hit-compare");
const require = createRequire(import.meta.url);
const OXLINT = path.join(path.dirname(require.resolve("oxlint/package.json")), "bin/oxlint");
const CONFIG_FILE = ".oxlintrc.json";
const CONFIG_ARGS = ["-c", CONFIG_FILE, "--disable-nested-config", "--no-ignore"];
const TYPESCRIPT_FILES = ["**/*.ts", "**/*.tsx"];
const snapshots = snapshotArgs("hit-compare.ts");

if (!existsSync(path.join(root, "dist/plugin.mjs"))) {
  console.error("dist/plugin.mjs is missing: run `pnpm build` first (the presets load it).");
  process.exit(2);
}

type Hits = Map<string, string[]>; // rule → "file:line" for every hit
interface LintResult {
  hits: Hits;
  fatal: string[];
}

function emptyHits(): Hits {
  return new Map(RULES.map((rule) => [rule, []]));
}

const ESLINT_SEVERITY = { allow: "off", warn: "warn", deny: "error" } as const;
type Severity = keyof typeof ESLINT_SEVERITY;
type OxlintRule = Severity | [Severity, ...unknown[]];
interface RuleConfig {
  rules: Record<string, OxlintRule>;
  overrides?: { files: string[]; rules: Record<string, OxlintRule> }[];
}

function oxlintJson<T>(cwd: string, args: string[], expectedStatuses: number[]): T {
  const result = spawnSync(process.execPath, [OXLINT, ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (!expectedStatuses.includes(result.status ?? -1)) {
    throw new Error(`oxlint failed (exit ${result.status}): ${result.stderr || result.stdout}`);
  }
  try {
    return JSON.parse(result.stdout) as T;
  } catch {
    throw new Error(`oxlint output was not JSON (exit ${result.status}): ${result.stderr}`);
  }
}

function enables(config: RuleConfig, rule: string): boolean {
  return [config.rules, ...(config.overrides ?? []).map((o) => o.rules)].some((rules) => {
    const setting = rules[rule];
    const severity = Array.isArray(setting) ? setting[0] : setting;
    return severity === "deny" || severity === "warn";
  });
}

const publishedPresets = PRESETS.map((name) => ({
  name,
  config: oxlintJson<RuleConfig>(root, ["-c", `presets/${name}.json`, "--print-config"], [0]),
}));
const rulePresets = new Map(
  RULES.map((rule) => [
    rule,
    publishedPresets.filter(({ config }) => enables(config, rule)).map(({ name }) => name),
  ]),
);

function configure(tree: string, firstFile: string): RuleConfig {
  const presets = path.relative(tree, path.join(root, "presets"));
  writeFileSync(
    path.join(tree, CONFIG_FILE),
    JSON.stringify({
      extends: PRESETS.map((preset) => `${presets}/${preset}.json`),
      ...CONSUMER_RULES,
    }),
  );
  // An explicit path keeps --print-config working inside the ignored .trial directory.
  const config = oxlintJson<RuleConfig>(
    tree,
    [...CONFIG_ARGS, "--print-config", "--", firstFile],
    [0],
  );
  const missing = RULES.filter((rule) => !rulePresets.get(rule)?.length || !enables(config, rule));
  if (missing.length) throw new Error(`Rules without an active comparison: ${missing.join(", ")}`);
  return config;
}

function runOxlint(tree: string, files: string[]): LintResult {
  const { diagnostics, number_of_files: fileCount } = oxlintJson<{
    diagnostics: Diagnostic[];
    number_of_files: number;
  }>(tree, [...CONFIG_ARGS, "-f", "json", "--", ...files], [0, 1]);
  if (fileCount !== files.length) {
    throw new Error(`Oxlint selected ${fileCount} files; expected ${files.length}`);
  }
  const hits = emptyHits();
  const fatal: string[] = [];
  for (const d of diagnostics) {
    const rule = ruleOf(d);
    const line = d.labels?.[0]?.span.line;
    if (rule === PARSE_OR_CONFIG_ERROR) {
      fatal.push(`${d.filename}:${line ?? "?"}: ${d.message}`);
    } else if (rule.startsWith("od/")) {
      const ruleHits = hits.get(rule);
      if (!ruleHits || !d.filename || !line) {
        throw new Error(`Unexpected Oxlint diagnostic for ${rule}: ${d.message}`);
      }
      const file = path.relative(tree, path.resolve(tree, d.filename)).split(path.sep).join("/");
      ruleHits.push(`${file}:${line}`);
    }
  }
  return { hits, fatal };
}

function eslintRule(setting: OxlintRule): Linter.RuleEntry {
  const [severity, ...options] = Array.isArray(setting) ? setting : [setting];
  const level = ESLINT_SEVERITY[severity];
  if (!level) {
    throw new Error(`Unexpected Oxlint severity: ${severity}`);
  }
  return options.length ? [level, ...options] : level;
}

function eslintRuleConfigs(config: RuleConfig): Linter.Config[] {
  const base = { files: TYPESCRIPT_FILES, rules: config.rules };
  const layers = [base, ...(config.overrides ?? [])].toReversed();
  const entries: Linter.Config[] = [];
  // Oxlint replaces the entire setting in an override. Give each rule only one matching
  // config entry per file so ESLint cannot inherit options from a lower-priority setting.
  for (const rule of RULES) {
    let ignores: string[] = [];
    for (const layer of layers) {
      const setting = layer.rules[rule];
      if (setting === undefined) continue;
      entries.push({ files: layer.files, ignores, rules: { [rule]: eslintRule(setting) } });
      ignores = [...ignores, ...layer.files];
    }
  }
  return entries;
}

async function runEslint(tree: string, files: string[], config: RuleConfig): Promise<LintResult> {
  const eslint = new ESLint({
    cwd: tree,
    overrideConfigFile: true,
    ignore: false,
    overrideConfig: [
      {
        files: TYPESCRIPT_FILES,
        languageOptions: { parser: tsParser, parserOptions: { ecmaFeatures: { jsx: true } } },
        linterOptions: { reportUnusedDisableDirectives: "off" },
        plugins: { od: plugin },
      },
      ...eslintRuleConfigs(config),
    ],
  });
  const hits = emptyHits();
  const fatal: string[] = [];
  const results = await eslint.lintFiles(files);
  if (results.length !== files.length) {
    throw new Error(`ESLint selected ${results.length} files; expected ${files.length}`);
  }
  for (const result of results) {
    const file = path.relative(tree, result.filePath).split(path.sep).join("/");
    for (const m of result.messages) {
      if (m.fatal || !m.ruleId) fatal.push(`${file}:${m.line ?? "?"}: ${m.message}`);
      else hits.get(m.ruleId)?.push(`${file}:${m.line}`);
    }
  }
  return { hits, fatal };
}

/** Entries of `a` not matched by an entry of `b` (multiset difference), with counts. */
function only(a: string[], b: string[]): string[] {
  const left = new Map<string, number>();
  for (const key of b) left.set(key, (left.get(key) ?? 0) + 1);
  const extra = new Map<string, number>();
  for (const key of a) {
    const n = left.get(key) ?? 0;
    if (n > 0) left.set(key, n - 1);
    else extra.set(key, (extra.get(key) ?? 0) + 1);
  }
  return [...extra].map(([key, n]) => (n > 1 ? `${key} x${n}` : key)).toSorted();
}

let mismatch = false;
for (const snapshot of snapshots) {
  const { repo, head, tree, files } = exportSnapshot(
    snapshot,
    path.join(out, path.basename(snapshot)),
  );
  const firstFile = files[0];
  if (!firstFile) throw new Error(`No files in the lint scope of ${repo} @ ${head}`);
  const config = configure(tree, firstFile);
  const oxlint = runOxlint(tree, files);
  const eslint = await runEslint(tree, files, config);
  const rules = RULES.map((rule) => {
    const e = eslint.hits.get(rule) ?? [];
    const o = oxlint.hits.get(rule) ?? [];
    return {
      rule,
      presets: rulePresets.get(rule) ?? [],
      eslint: e.length,
      oxlint: o.length,
      files: new Set(e.map((k) => k.slice(0, k.lastIndexOf(":")))).size,
      onlyEslint: only(e, o),
      onlyOxlint: only(o, e),
    };
  });
  const same =
    eslint.fatal.length === 0 &&
    oxlint.fatal.length === 0 &&
    rules.every((r) => !r.onlyEslint.length && !r.onlyOxlint.length);
  if (!same) mismatch = true;
  writeFileSync(
    path.join(out, repo, "hits.json"),
    `${JSON.stringify(
      {
        repo,
        head,
        files: files.length,
        eslintFatal: eslint.fatal,
        oxlintFatal: oxlint.fatal,
        rules,
      },
      null,
      2,
    )}\n`,
  );
  console.log(`${repo} @ ${head}: ${files.length} files, ${same ? "identical" : "DIFFERENT"}`);
  for (const r of rules) {
    const diff =
      r.onlyEslint.length || r.onlyOxlint.length
        ? `only ESLint: ${r.onlyEslint.slice(0, 5).join(", ") || "-"}, only Oxlint: ${r.onlyOxlint.slice(0, 5).join(", ") || "-"}`
        : "same lines";
    console.log(
      `  ${r.rule.padEnd(30)} ESLint ${String(r.eslint).padStart(4)}  Oxlint ${String(r.oxlint).padStart(4)}  (${r.files} files)  ${diff}  [${r.presets.join(", ")}]`,
    );
  }
  for (const f of eslint.fatal.slice(0, 5)) console.log(`  ESLint could not lint ${f}`);
  for (const f of oxlint.fatal.slice(0, 5)) console.log(`  Oxlint could not lint ${f}`);
}
console.log(`wrote ${path.relative(root, out)}/<repo>/hits.json`);
process.exitCode = mismatch ? 1 : 0;
