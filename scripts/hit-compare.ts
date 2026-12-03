// Hit comparison, required before every Oxlint upgrade (docs/decisions/0001-oxlint.md): on real
// code, ESLint and Oxlint must report the same lines for the rules that were measured when Oxlint
// was chosen. ESLint runs the plugin from src/ with typescript-eslint's parser; Oxlint runs the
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
import { type Diagnostic, ruleOf } from "./lib/oxlint-diagnostics.ts";
import { CONSUMER_RULES, exportSnapshot, snapshotArgs } from "./lib/snapshot.ts";

const RULES = ["od/no-locale-branch", "od/no-raw-storage", "od/no-shell-imports-product"];

const root = path.resolve(import.meta.dirname, "..");
const out = path.join(root, ".trial/hit-compare");
const require = createRequire(import.meta.url);
const OXLINT = path.join(path.dirname(require.resolve("oxlint/package.json")), "bin/oxlint");
const snapshots = snapshotArgs("hit-compare.ts");

if (!existsSync(path.join(root, "dist/plugin.mjs"))) {
  console.error("dist/plugin.mjs is missing: run `pnpm build` first (the presets load it).");
  process.exit(2);
}

type Hits = Map<string, string[]>; // rule → "file:line" for every hit

function emptyHits(): Hits {
  return new Map(RULES.map((rule) => [rule, []]));
}

function runOxlint(tree: string, files: string[]): Hits {
  const presets = path.relative(tree, path.join(root, "presets"));
  writeFileSync(
    path.join(tree, ".oxlintrc.json"),
    JSON.stringify({
      extends: [`${presets}/base.json`, `${presets}/platform-boundary.json`],
      ...CONSUMER_RULES,
    }),
  );
  const result = spawnSync(process.execPath, [OXLINT, "-f", "json", ...files], {
    cwd: tree,
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
  });
  let diagnostics: Diagnostic[];
  try {
    diagnostics = (JSON.parse(result.stdout) as { diagnostics: Diagnostic[] }).diagnostics;
  } catch {
    throw new Error(`oxlint output was not JSON (exit ${result.status}): ${result.stderr}`);
  }
  const hits = emptyHits();
  for (const d of diagnostics) {
    hits.get(ruleOf(d))?.push(`${d.filename}:${d.labels?.[0]?.span.line ?? 0}`);
  }
  return hits;
}

async function runEslint(tree: string, files: string[]): Promise<{ hits: Hits; fatal: string[] }> {
  const rules = Object.fromEntries(
    RULES.map((rule) => [rule, (CONSUMER_RULES.rules[rule] ?? "error") as Linter.RuleEntry]),
  );
  const eslint = new ESLint({
    cwd: tree,
    overrideConfigFile: true,
    overrideConfig: [
      {
        files: ["**/*.ts", "**/*.tsx", "**/*.mts", "**/*.cts"],
        languageOptions: { parser: tsParser, parserOptions: { ecmaFeatures: { jsx: true } } },
        linterOptions: { reportUnusedDisableDirectives: "off" },
        plugins: { od: plugin as unknown as ESLint.Plugin },
        rules,
      },
      ...CONSUMER_RULES.overrides.map((o) => ({
        files: o.files,
        rules: o.rules as Linter.RulesRecord,
      })),
    ],
  });
  const hits = emptyHits();
  const fatal: string[] = [];
  for (const result of await eslint.lintFiles(files)) {
    const file = path.relative(tree, result.filePath).split(path.sep).join("/");
    for (const m of result.messages) {
      if (m.fatal) fatal.push(`${file}:${m.line}: ${m.message}`);
      else if (m.ruleId) hits.get(m.ruleId)?.push(`${file}:${m.line}`);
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
  return [...extra].map(([key, n]) => (n > 1 ? `${key} x${n}` : key)).sort();
}

let mismatch = false;
for (const snapshot of snapshots) {
  const { repo, head, tree, files } = exportSnapshot(
    snapshot,
    path.join(out, path.basename(snapshot)),
  );
  const oxlint = runOxlint(tree, files);
  const eslint = await runEslint(tree, files);
  const rules = RULES.map((rule) => {
    const e = eslint.hits.get(rule) ?? [];
    const o = oxlint.get(rule) ?? [];
    return {
      rule,
      eslint: e.length,
      oxlint: o.length,
      files: new Set(e.map((k) => k.slice(0, k.lastIndexOf(":")))).size,
      onlyEslint: only(e, o),
      onlyOxlint: only(o, e),
    };
  });
  const same =
    eslint.fatal.length === 0 && rules.every((r) => !r.onlyEslint.length && !r.onlyOxlint.length);
  if (!same) mismatch = true;
  writeFileSync(
    path.join(out, repo, "hits.json"),
    `${JSON.stringify({ repo, head, files: files.length, eslintFatal: eslint.fatal, rules }, null, 2)}\n`,
  );
  console.log(`${repo} @ ${head}: ${files.length} files, ${same ? "identical" : "DIFFERENT"}`);
  for (const r of rules) {
    const diff = r.onlyEslint.length + r.onlyOxlint.length;
    console.log(
      `  ${r.rule.padEnd(30)} ESLint ${String(r.eslint).padStart(4)}  Oxlint ${String(r.oxlint).padStart(4)}  (${r.files} files)  ${diff === 0 ? "same lines" : `only ESLint: ${r.onlyEslint.slice(0, 5).join(", ") || "-"}; only Oxlint: ${r.onlyOxlint.slice(0, 5).join(", ") || "-"}`}`,
    );
  }
  for (const f of eslint.fatal.slice(0, 5)) console.log(`  ESLint could not parse ${f}`);
}
console.log(`wrote ${path.relative(root, out)}/<repo>/hits.json`);
process.exitCode = mismatch ? 1 : 0;
