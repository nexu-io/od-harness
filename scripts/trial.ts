// Trial run of the presets on read-only snapshots of product repositories. The lint scope is
// exported with `git archive` into .trial/<repo>/tree (the snapshot is never written), then:
// per-rule hit counts, parse errors, single-file cold-start timings, an example
// oxlint-suppressions.json, and the overflow behaviour of the baseline.
// Run after `pnpm build`:  node scripts/trial.ts <snapshot-dir> [<snapshot-dir> ...]
import { spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { type Diagnostic, PARSE_OR_CONFIG_ERROR, ruleOf } from "./lib/oxlint-diagnostics.ts";
import { CONSUMER_RULES, exportSnapshot, snapshotArgs } from "./lib/snapshot.ts";

const root = path.resolve(import.meta.dirname, "..");
const out = path.join(root, ".trial");
const require = createRequire(import.meta.url);
const OXLINT = path.join(path.dirname(require.resolve("oxlint/package.json")), "bin/oxlint");
const snapshots = snapshotArgs("trial.ts");

function oxlint(
  cwd: string,
  args: string[],
): { status: number; ms: number; diagnostics: Diagnostic[]; raw: string } {
  const start = process.hrtime.bigint();
  const result = spawnSync(process.execPath, [OXLINT, ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
  });
  const ms = Number(process.hrtime.bigint() - start) / 1e6;
  let diagnostics: Diagnostic[] = [];
  if (args.includes("json")) {
    try {
      diagnostics = (JSON.parse(result.stdout) as { diagnostics: Diagnostic[] }).diagnostics;
    } catch {
      throw new Error(
        `oxlint output was not JSON (exit ${result.status}): ${result.stderr.slice(0, 2000)}`,
      );
    }
  }
  return { status: result.status ?? 1, ms, diagnostics, raw: result.stdout + result.stderr };
}

function median(values: number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  return Math.round(sorted[Math.floor(sorted.length / 2)] as number);
}

if (!existsSync(path.join(root, "dist/plugin.mjs"))) {
  console.error("dist/plugin.mjs is missing: run `pnpm build` first (the presets load it).");
  process.exit(2);
}

const summary: Record<string, unknown> = {};
for (const snapshot of snapshots) {
  // 1. Export the lint scope (read-only on the snapshot).
  const { repo, head, clean, tree, files } = exportSnapshot(
    snapshot,
    path.join(out, path.basename(snapshot)),
  );
  const dir = path.dirname(tree);
  writeFileSync(path.join(dir, "files.txt"), `${files.join("\n")}\n`);

  // 2. Consumer config: base + platform-boundary presets, as an adopting repository would write it.
  const presets = path.relative(tree, path.join(root, "presets"));
  writeFileSync(
    path.join(tree, ".oxlintrc.json"),
    JSON.stringify(
      {
        extends: [`${presets}/base.json`, `${presets}/platform-boundary.json`],
        ...CONSUMER_RULES,
      },
      null,
      2,
    ),
  );

  // 3. Full run: hits per rule, split by area.
  const full = oxlint(tree, ["-f", "json", ...files]);
  const perRule: Record<string, { total: number; studio: number; other: number; files: number }> =
    {};
  const filesPerRule = new Map<string, Set<string>>();
  for (const d of full.diagnostics) {
    const rule = ruleOf(d);
    const entry = (perRule[rule] ??= { total: 0, studio: 0, other: 0, files: 0 });
    entry.total++;
    if (d.filename?.startsWith("studio/")) entry.studio++;
    else entry.other++;
    if (d.filename) {
      const set = filesPerRule.get(rule) ?? new Set<string>();
      set.add(d.filename);
      filesPerRule.set(rule, set);
    }
  }
  for (const [rule, set] of filesPerRule) if (perRule[rule]) perRule[rule].files = set.size;
  const parseErrors = full.diagnostics.filter((d) => ruleOf(d) === PARSE_OR_CONFIG_ERROR);

  // 4. Single-file cold start (new process each time, 5 runs, median).
  const bySize = files
    .map((f) => ({ f, lines: readFileSync(path.join(tree, f), "utf8").split("\n").length }))
    .toSorted((a, b) => a.lines - b.lines);
  const largest = bySize[bySize.length - 1];
  const medianFile = bySize[Math.floor(bySize.length / 2)];
  const timing: Record<string, { file: string; lines: number; ms: number }> = {};
  const picks: [string, { f: string; lines: number } | undefined][] = [
    ["largest", largest],
    ["median", medianFile],
  ];
  for (const [label, pick] of picks) {
    if (!pick) continue;
    const runs = Array.from({ length: 5 }, () => oxlint(tree, ["-f", "json", pick.f]).ms);
    timing[label] = { file: pick.f, lines: pick.lines, ms: median(runs) };
  }

  // 5. Example baseline: suppress everything, then re-run with the baseline in place.
  const suppress = oxlint(tree, ["--suppress-all", ...files]);
  copyFileSync(
    path.join(tree, "oxlint-suppressions.json"),
    path.join(dir, "oxlint-suppressions.json"),
  );
  const baseline = JSON.parse(
    readFileSync(path.join(dir, "oxlint-suppressions.json"), "utf8"),
  ) as Record<string, Record<string, { count: number }>>;
  const baselineTotal = Object.values(baseline).reduce(
    (sum, rules) => sum + Object.values(rules).reduce((s, r) => s + r.count, 0),
    0,
  );
  const after = oxlint(tree, ["-f", "json", ...files]);
  const leftAfterBaseline: Record<string, number> = {};
  for (const d of after.diagnostics)
    leftAfterBaseline[ruleOf(d)] = (leftAfterBaseline[ruleOf(d)] ?? 0) + 1;

  // 6. Overflow: one new locale branch in the file with the most existing ones.
  const localeFiles = Object.entries(baseline)
    .map(([file, rules]) => [file, rules["od/no-locale-branch"]?.count ?? 0] as const)
    .toSorted((a, b) => b[1] - a[1]);
  let overflow: Record<string, unknown> = {};
  const target = localeFiles[0];
  if (target && target[1] > 0) {
    const abs = path.join(tree, target[0]);
    const original = readFileSync(abs, "utf8");
    appendFileSync(
      abs,
      "\nexport const __trialLabel = (isZh: boolean) => (isZh ? '试' : 'Trial');\n",
    );
    const res = oxlint(tree, ["-f", "json", target[0]]);
    writeFileSync(abs, original);
    overflow = {
      file: target[0],
      existing: target[1],
      added: 1,
      reported: res.diagnostics.filter((d) => d.code === "od(no-locale-branch)").length,
      exit: res.status,
    };
  }

  const result = {
    snapshot: repo,
    head,
    snapshotClean: clean,
    files: files.length,
    lintedFiles: files.length,
    fullRunMs: Math.round(full.ms),
    parseErrors: parseErrors.length,
    parseErrorSamples: parseErrors.slice(0, 5).map((d) => `${d.filename}: ${d.message}`),
    perRule: Object.fromEntries(
      Object.entries(perRule).toSorted((a, b) => b[1].total - a[1].total),
    ),
    timing,
    baseline: {
      exit: suppress.status,
      files: Object.keys(baseline).length,
      entries: baselineTotal,
      afterBaselineExit: after.status,
      leftAfterBaseline,
    },
    overflow,
  };
  writeFileSync(path.join(dir, "counts.json"), `${JSON.stringify(result, null, 2)}\n`);
  summary[repo] = result;
  console.log(
    `${repo} @ ${head}: ${files.length} files, ${Math.round(full.ms)} ms, parse errors ${parseErrors.length}, baseline ${baselineTotal} in ${Object.keys(baseline).length} files, cold start ${timing.largest?.ms} ms (${timing.largest?.lines} lines) / ${timing.median?.ms} ms (${timing.median?.lines} lines)`,
  );
}

writeFileSync(path.join(out, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
console.log(
  `wrote ${path.relative(root, out)}/summary.json and per-repo counts.json, oxlint-suppressions.json`,
);
