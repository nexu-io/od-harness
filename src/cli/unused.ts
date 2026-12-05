// od-harness unused --base <ref>: unused files, exports and dependencies (knip). knip runs on the
// working tree and on a checkout of the base commit, both with the working tree's knip
// configuration; a finding fails only when the base does not have it. A file that git sees as
// renamed keeps the findings it had under its old path. This is the incremental logic of the
// maintainability report openmotion and opengame ran before, made blocking. Tags in comments that
// hide an export from knip fail when this change adds them or puts an export under one, and so do
// tracked files it adds or edits that .gitignore keeps away from knip.
//
// od-harness ignores no path or file name of its own here: what knip leaves out comes only from the
// consumer's knip configuration (`entry`, `ignore`, …), which the owner reviews, and from what knip
// itself skips (.gitignore). `clones.ignore` in .harness/config.json does not apply to `unused`.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import {
  type Checkout,
  type InstallDependencies,
  checkoutCommit,
  installFromLockfile,
  linkNodeModules,
  unlinkNodeModules,
} from "./checkout.ts";
import { EnvironmentError, UsageError, changedLines, renamesSince, resolveRef } from "./git.ts";
import { SCRIPT_EXTENSIONS, changedIgnoredFiles, hidingTags, scriptPathspecs } from "./hiding.ts";

import {
  commandDocs,
  finding as reportFinding,
  guidance,
  type Finding as ReportFinding,
  type Outcome,
} from "./reporter.ts";

const UNUSED_DOCS = commandDocs("unused");
const DEPENDENCY_KEYS = ["dependencies", "devDependencies", "optionalPeerDependencies"] as const;
/** The configuration files knip looks for (besides package.json#knip): its KNIP_CONFIG_LOCATIONS. */
export const KNIP_CONFIGS: string[] = [
  "knip.json",
  "knip.jsonc",
  ".knip.json",
  ".knip.jsonc",
  "knip.ts",
  "knip.js",
  "knip.config.ts",
  "knip.config.js",
];

type FindingType = "files" | "exports" | "dependencies";

interface KnipFinding {
  type: FindingType;
  /** The file knip reports it in (package.json for dependencies), relative to the working directory. */
  file: string;
  /** The export or dependency name; the file path for unused files. */
  name: string;
  line?: number;
  /** For dependencies: the package.json field. */
  field?: string;
}

export type { KnipFinding as Finding };

export interface UnusedOptions {
  cwd: string;
  base: string;
  /** Installs the base's own dependencies when knip fails on it; tests replace it. */
  installBaseDependencies?: InstallDependencies;
}

export interface UnusedResult extends Outcome {
  summary: string;
}

interface KnipItem {
  name: string;
  line?: number;
}

type KnipRow = { file: string } & Partial<Record<string, KnipItem[]>>;

/** knip's CLI entry, resolved from od-harness's own dependencies. */
function knipBin(): string {
  const require = createRequire(import.meta.url);
  let dir = path.dirname(require.resolve("knip"));
  for (;;) {
    const manifest = path.join(dir, "package.json");
    if (
      existsSync(manifest) &&
      (JSON.parse(readFileSync(manifest, "utf8")) as { name?: string }).name === "knip"
    ) {
      return path.join(dir, "bin/knip.js");
    }
    const parent = path.dirname(dir);
    if (parent === dir) throw new EnvironmentError("cannot locate the knip package");
    dir = parent;
  }
}

/** knip exited with an error: it could not load the project (its configuration, a plugin's file). */
class KnipFailed extends Error {
  override name = "KnipFailed";
  exit: string;
  output: string;
  constructor(exit: string, output: string) {
    super(`knip exited with ${exit}: ${output}`);
    this.exit = exit;
    this.output = output;
  }
}

function runKnip(dir: string, label: string): KnipFinding[] {
  const result = spawnSync(
    process.execPath,
    [
      knipBin(),
      "--reporter",
      "json",
      "--no-exit-code",
      "--no-progress",
      "--no-config-hints",
      "--include",
      "files,exports,dependencies",
    ],
    {
      cwd: dir,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    },
  );
  if (result.error) throw result.error;
  const output = (result.stderr.trim() || result.stdout.trim()).slice(-2000);
  if (result.status !== 0) throw new KnipFailed(String(result.status ?? result.signal), output);
  let rows: KnipRow[];
  try {
    rows = (JSON.parse(result.stdout) as { issues: KnipRow[] }).issues;
    if (!Array.isArray(rows)) throw new TypeError("no issues array");
  } catch (error) {
    throw new EnvironmentError(
      `knip printed no JSON report on ${label} (${String(error)}): ${output}`,
    );
  }
  const findings: KnipFinding[] = [];
  for (const row of rows) {
    for (const item of row.files ?? [])
      findings.push({ type: "files", file: item.name, name: item.name });
    for (const item of row.exports ?? []) {
      findings.push({ type: "exports", file: row.file, name: item.name, ...lineOf(item) });
    }
    for (const field of DEPENDENCY_KEYS) {
      for (const item of row[field] ?? []) {
        findings.push({
          type: "dependencies",
          file: row.file,
          name: item.name,
          field,
          ...lineOf(item),
        });
      }
    }
  }
  return findings;
}

function lineOf(item: KnipItem): { line?: number } {
  return item.line === undefined ? {} : { line: item.line };
}

function readPackageJson(dir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as Record<
    string,
    unknown
  >;
}

/**
 * Both sides are analysed with the working tree's knip configuration, so only code changes count:
 * a configuration change (owner-reviewed) neither creates nor hides findings by itself.
 */
function applyWorkingConfig(cwd: string, baseDir: string): void {
  for (const file of KNIP_CONFIGS) {
    rmSync(path.join(baseDir, file), { force: true });
    if (existsSync(path.join(cwd, file)))
      copyFileSync(path.join(cwd, file), path.join(baseDir, file));
  }
  const head = readPackageJson(cwd);
  const base = readPackageJson(baseDir);
  if (JSON.stringify(head.knip) === JSON.stringify(base.knip)) return;
  if (head.knip === undefined) delete base.knip;
  else base.knip = head.knip;
  writeFileSync(path.join(baseDir, "package.json"), JSON.stringify(base, null, 2));
}

const key = (finding: KnipFinding): string =>
  JSON.stringify([finding.type, finding.file, finding.name]);

/** Findings of `head` that `base` does not have, counting duplicates (a multiset difference). */
export function addedFindings(base: KnipFinding[], head: KnipFinding[]): KnipFinding[] {
  const remaining = new Map<string, number>();
  for (const finding of base) remaining.set(key(finding), (remaining.get(key(finding)) ?? 0) + 1);
  return head.filter((finding) => {
    const left = remaining.get(key(finding)) ?? 0;
    if (left === 0) return true;
    remaining.set(key(finding), left - 1);
    return false;
  });
}

/** Base findings under the paths their files have now (old path → new path for renamed files). */
export function followRenames(
  findings: KnipFinding[],
  renames: Map<string, string>,
): KnipFinding[] {
  const moved = new Map([...renames].map(([to, from]) => [from, to]));
  return findings.map((finding) => {
    const file = moved.get(finding.file) ?? finding.file;
    return { ...finding, file, name: finding.type === "files" ? file : finding.name };
  });
}

const GUIDANCE: Record<FindingType, { what: (n: number) => string; fix: string }> = {
  files: {
    what: (n) =>
      (n === 1 ? "A new unused file" : `${n} new unused files`) + " (no entry point imports it):",
    fix: 'Fix: import the file where it is needed, or delete it. Exemption: a file that runs on its own (a script, a worker, a config) is an entry point; add it to "entry" in the knip configuration, which the owner reviews.',
  },
  exports: {
    what: (n) =>
      (n === 1 ? "A new unused export" : `${n} new unused exports`) + " (not imported anywhere):",
    fix: 'Fix: delete the export, or the code, if nothing needs it, or import it where it is meant to be used; do not export code for later. Exemption: an export used where knip cannot see it goes into the knip configuration ("entry", "ignore", "ignoreExportsUsedInFile"), which the owner reviews.',
  },
  dependencies: {
    what: (n) =>
      (n === 1 ? "A new unused dependency" : `${n} new unused dependencies`) +
      " (no analysed file imports it):",
    fix: 'Fix: remove it from package.json and the lockfile, or import it where it is used. Exemption: a dependency used where knip cannot see it goes into "ignoreDependencies" in the knip configuration, which the owner reviews.',
  },
};

function describe(finding: KnipFinding): string {
  const at = finding.line === undefined ? finding.file : `${finding.file}:${finding.line}`;
  if (finding.type === "files") return finding.file;
  if (finding.type === "exports") return `${at} ${finding.name}`;
  return `${at} ${finding.field ?? "dependencies"} ${finding.name}`;
}

/**
 * knip on the base checkout. It first runs with the working tree's node_modules (what CI
 * installed for this change). When that fails, typically because the change removed a package
 * that a tool configuration of the base imports, the base's own dependencies are installed from
 * its lockfile in the checkout, and knip runs once more.
 */
function analyseBase(
  checkout: Checkout,
  at: string,
  install: InstallDependencies,
  notes: string[],
): KnipFinding[] {
  const links = linkNodeModules(checkout);
  let first: KnipFailed;
  try {
    return runKnip(checkout.dir, at);
  } catch (error) {
    if (!(error instanceof KnipFailed)) throw error;
    first = error;
  }
  // Never install into the links: they point at the working tree's node_modules.
  unlinkNodeModules(links);
  const cannot = `knip cannot load the tool configuration of ${at} with this change's dependencies`;
  let ran: string;
  try {
    ran = install(checkout.dir, checkout.root);
  } catch (error) {
    throw new EnvironmentError(
      `${cannot} (knip said: ${first.output}), and the dependencies of ${at} could not be installed in its checkout: ${(error as Error).message}. Fix: if the change removed a package that a configuration file of ${at} imports, check that ${at} has a committed lockfile and that its dependencies install; otherwise fix the configuration knip names. See ${UNUSED_DOCS}`,
    );
  }
  notes.push(`${cannot}; installed its own dependencies (\`${ran}\`) and analysed it again.`);
  try {
    return runKnip(checkout.dir, at);
  } catch (error) {
    if (!(error instanceof KnipFailed)) throw error;
    throw new EnvironmentError(
      `${cannot} (knip said: ${first.output}), nor with its own dependencies (\`${ran}\` in its checkout): knip said: ${error.output}. This change's knip configuration is applied to ${at} too, so a configuration ${at} cannot satisfy fails there. Fix: make the configuration change in a change of its own and merge it first, or fix the file knip names. See ${UNUSED_DOCS}`,
    );
  }
}

export function runUnused(options: UnusedOptions): UnusedResult {
  const { cwd } = options;
  if (!options.base) throw new UsageError("missing --base <ref>");
  const commit = resolveRef(cwd, options.base);
  const at = `${options.base} (${commit.slice(0, 10)})`;
  if (!existsSync(path.join(cwd, "package.json"))) {
    throw new EnvironmentError(
      `no package.json in ${cwd}: run od-harness unused from the package root.`,
    );
  }
  const notes: string[] = [];
  let head: KnipFinding[];
  try {
    head = runKnip(cwd, "the working tree");
  } catch (error) {
    if (!(error instanceof KnipFailed)) throw error;
    throw new EnvironmentError(
      `knip failed on the working tree (exit ${error.exit}). It loads the repository's tool configurations (vite.config.ts, …), so install the dependencies first. knip said: ${error.output}`,
    );
  }
  let base: KnipFinding[] = [];
  const checkout = checkoutCommit(cwd, commit);
  try {
    if (existsSync(path.join(checkout.dir, "package.json"))) {
      applyWorkingConfig(cwd, checkout.dir);
      base = analyseBase(
        checkout,
        at,
        options.installBaseDependencies ?? installFromLockfile,
        notes,
      );
    } else {
      notes.push(`${at} has no package.json here; every finding counts as new.`);
    }
  } finally {
    checkout.cleanup();
  }
  const added = addedFindings(followRenames(base, renamesSince(cwd, commit)), head);
  const summary = `${head.length} findings, ${added.length} new against ${at}`;
  const errors: string[] = [];
  const findings: ReportFinding[] = [];
  for (const type of ["files", "exports", "dependencies"] as const) {
    const ofType = added.filter((finding) => finding.type === type);
    if (ofType.length === 0) continue;
    const parts = guidance(GUIDANCE[type].fix);
    for (const item of ofType) {
      findings.push(
        reportFinding({
          ruleId: `unused/${type}`,
          file: item.file,
          line: item.line ?? null,
          message: `${GUIDANCE[type].what(1)} ${describe(item)}`,
          fix: parts.get("Fix") ?? "Remove the unused item or use it where it is needed.",
          exemption: parts.get("Exemption") ?? "Use owner-reviewed knip configuration.",
          docs: UNUSED_DOCS,
        }),
      );
    }
    errors.push(
      GUIDANCE[type].what(ofType.length),
      ...ofType.slice(0, 50).map((finding) => `  ${describe(finding)}`),
      ...(ofType.length > 50 ? [`  … and ${ofType.length - 50} more`] : []),
      GUIDANCE[type].fix,
    );
  }
  const scripts = scriptPathspecs(SCRIPT_EXTENSIONS);
  const changed = changedLines(cwd, commit, scripts);
  const tagged = hidingTags(cwd, changed);
  for (const { file, line, tag } of tagged) {
    findings.push(
      reportFinding({
        ruleId: "unused/hiding-tag",
        file,
        line,
        message: `The ${tag} tag hides an export from knip.`,
        fix: "Remove the tag, then delete the export if unused or import it where it is used.",
        exemption:
          "Use owner-reviewed knip entry, ignore or ignoreExportsUsedInFile configuration.",
        docs: UNUSED_DOCS,
      }),
    );
  }
  if (tagged.length > 0) {
    errors.push(
      `This change adds tags (@public, @beta, @alias) in comments that hide exports from knip, or exports under such a tag: ${tagged
        .slice(0, 10)
        .map(({ file, line, tag }) => `${file}:${line} (${tag})`)
        .join(
          ", ",
        )}${tagged.length > 10 ? ", …" : ""}. knip never reports an export tagged @public, @beta or @alias, so the tag takes it out of this gate without review. Fix: remove the tag; delete the export if nothing imports it, or import it where it is used. Exemption: an export used where knip cannot see it goes into the knip configuration ("entry", "ignore", "ignoreExportsUsedInFile"), which the owner reviews.`,
    );
  }
  // knip skips files that .gitignore excludes, also tracked ones.
  const ignored = changedIgnoredFiles(cwd, commit, changed, scripts);
  for (const file of ignored) {
    findings.push(
      reportFinding({
        ruleId: "unused/ignored-file",
        file,
        message: ".gitignore hides this changed tracked file from knip.",
        fix: "Adjust the matching .gitignore rule so knip analyses the file.",
        exemption:
          "Use an owner-reviewed knip ignore or entry setting once .gitignore no longer excludes the file.",
        docs: UNUSED_DOCS,
      }),
    );
  }
  if (ignored.length > 0) {
    errors.push(
      `knip does not analyse these tracked files, because .gitignore excludes them, and this change adds or edits them or the ignore rules: ${ignored.slice(0, 10).join(", ")}${ignored.length > 10 ? ", …" : ""}. The gate cannot see whether they or their exports are used. Fix: change the .gitignore rule so it no longer matches them, or add a \`!path\` exception after it, so knip analyses them; a rule that excludes a parent directory (\`dir/\`) cannot be undone with \`!path\`, because git does not look inside an excluded directory: exclude its contents instead (\`dir/*\`), then add \`!dir/file\`. A file knip must not analyse is then excluded in the knip configuration ("ignore", or "entry" if it runs on its own), which the owner reviews. The knip configuration alone does not exempt a file that .gitignore excludes: this check reads only the ignore rules.`,
    );
  }
  if (errors.length > 0) {
    errors.push(
      `Only findings this change adds fail; the ${head.length - added.length} that ${at} already has are tolerated, and a file git sees as renamed keeps its findings. See ${UNUSED_DOCS}`,
    );
  }
  return { ok: errors.length === 0, errors, notes, summary, findings };
}
