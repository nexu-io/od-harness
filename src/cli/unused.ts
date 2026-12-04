// od-harness unused --base <ref>: unused files, exports and dependencies (knip). knip runs on the
// working tree and on a checkout of the base commit, both with the working tree's knip
// configuration; a finding fails only when the base does not have it. A file that git sees as
// renamed keeps the findings it had under its old path. This is the incremental logic of the
// maintainability report openmotion and opengame ran before, made blocking. JSDoc tags that hide
// an export from knip fail when this change adds them or puts an export under one, and so do
// tracked files it adds or edits that .gitignore keeps away from knip.
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import {
  type Checkout,
  EnvironmentError,
  UsageError,
  changedLines,
  checkoutCommit,
  packageDirs,
  renamesSince,
  resolveRef,
} from "./git.ts";
import { changedIgnoredFiles, hidingTags, scriptPathspecs } from "./hiding.ts";

const UNUSED_DOCS = "https://github.com/nexu-io/od-harness/blob/main/docs/unused.md";
const DEPENDENCY_KEYS = ["dependencies", "devDependencies", "optionalPeerDependencies"] as const;
/** The configuration files knip looks for (besides package.json#knip). */
const KNIP_CONFIGS = [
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

export interface Finding {
  type: FindingType;
  /** The file knip reports it in (package.json for dependencies), relative to the working directory. */
  file: string;
  /** The export or dependency name; the file path for unused files. */
  name: string;
  line?: number;
  /** For dependencies: the package.json field. */
  field?: string;
}

export interface UnusedOptions {
  cwd: string;
  base: string;
}

export interface UnusedResult {
  ok: boolean;
  errors: string[];
  notes: string[];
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

function runKnip(dir: string, label: string): Finding[] {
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
  if (result.status !== 0) {
    throw new EnvironmentError(
      `knip failed on ${label} (exit ${result.status ?? result.signal}). It loads the repository's tool configurations (vite.config.ts, …), so install the dependencies first. knip said: ${output}`,
    );
  }
  let rows: KnipRow[];
  try {
    rows = (JSON.parse(result.stdout) as { issues: KnipRow[] }).issues;
    if (!Array.isArray(rows)) throw new TypeError("no issues array");
  } catch (error) {
    throw new EnvironmentError(
      `knip printed no JSON report on ${label} (${String(error)}): ${output}`,
    );
  }
  const findings: Finding[] = [];
  for (const row of rows) {
    for (const item of row.files ?? [])
      findings.push({ type: "files", file: item.name, name: item.name });
    for (const item of row.exports ?? []) {
      findings.push({ type: "exports", file: row.file, name: item.name, ...line(item) });
    }
    for (const field of DEPENDENCY_KEYS) {
      for (const item of row[field] ?? []) {
        findings.push({
          type: "dependencies",
          file: row.file,
          name: item.name,
          field,
          ...line(item),
        });
      }
    }
  }
  return findings;
}

function line(item: KnipItem): { line?: number } {
  return item.line === undefined ? {} : { line: item.line };
}

/**
 * The base checkout resolves packages through the working tree's node_modules (CI installs only
 * the head): every directory with a package.json gets a link to its installed node_modules.
 */
function linkNodeModules(checkout: Checkout): void {
  for (const dir of packageDirs(checkout.top)) {
    const installed = path.join(checkout.top, dir, "node_modules");
    const target = path.join(checkout.root, dir, "node_modules");
    if (!existsSync(installed) || !statSync(installed).isDirectory()) continue;
    if (!existsSync(path.dirname(target)) || existsSync(target)) continue;
    symlinkSync(installed, target, "junction");
  }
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
  const read = (dir: string): Record<string, unknown> =>
    JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as Record<string, unknown>;
  const head = read(cwd);
  const base = read(baseDir);
  if (JSON.stringify(head.knip) === JSON.stringify(base.knip)) return;
  if (head.knip === undefined) delete base.knip;
  else base.knip = head.knip;
  writeFileSync(path.join(baseDir, "package.json"), JSON.stringify(base, null, 2));
}

const key = (finding: Finding): string =>
  JSON.stringify([finding.type, finding.file, finding.name]);

/** Findings of `head` that `base` does not have, counting duplicates (a multiset difference). */
export function addedFindings(base: Finding[], head: Finding[]): Finding[] {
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
export function followRenames(findings: Finding[], renames: Map<string, string>): Finding[] {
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

function describe(finding: Finding): string {
  const at = finding.line === undefined ? finding.file : `${finding.file}:${finding.line}`;
  if (finding.type === "files") return finding.file;
  if (finding.type === "exports") return `${at} ${finding.name}`;
  return `${at} ${finding.field ?? "dependencies"} ${finding.name}`;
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
  const head = runKnip(cwd, "the working tree");
  let base: Finding[] = [];
  const checkout = checkoutCommit(cwd, commit);
  try {
    if (existsSync(path.join(checkout.dir, "package.json"))) {
      linkNodeModules(checkout);
      applyWorkingConfig(cwd, checkout.dir);
      base = runKnip(checkout.dir, at);
    } else {
      notes.push(`${at} has no package.json here; every finding counts as new.`);
    }
  } finally {
    checkout.cleanup();
  }
  const added = addedFindings(followRenames(base, renamesSince(cwd, commit)), head);
  const summary = `${head.length} findings, ${added.length} new against ${at}`;
  const errors: string[] = [];
  for (const type of ["files", "exports", "dependencies"] as const) {
    const ofType = added.filter((finding) => finding.type === type);
    if (ofType.length === 0) continue;
    errors.push(
      GUIDANCE[type].what(ofType.length),
      ...ofType.slice(0, 50).map((finding) => `  ${describe(finding)}`),
      ...(ofType.length > 50 ? [`  … and ${ofType.length - 50} more`] : []),
      GUIDANCE[type].fix,
    );
  }
  const changed = changedLines(cwd, commit);
  const tagged = hidingTags(cwd, changed);
  if (tagged.length > 0) {
    errors.push(
      `This change adds JSDoc tags that hide exports from knip, or exports under such a tag: ${tagged.slice(0, 10).join(", ")}${tagged.length > 10 ? ", …" : ""}. knip never reports an export tagged @public, @beta or @alias, so the tag takes it out of this gate without review. Fix: remove the tag; delete the export if nothing imports it, or import it where it is used. Exemption: an export used where knip cannot see it goes into the knip configuration ("entry", "ignore", "ignoreExportsUsedInFile"), which the owner reviews.`,
    );
  }
  // knip skips files that .gitignore excludes, also tracked ones.
  const ignored = changedIgnoredFiles(cwd, changed, scriptPathspecs());
  if (ignored.length > 0) {
    errors.push(
      `This change adds or edits tracked files that .gitignore excludes: ${ignored.slice(0, 10).join(", ")}${ignored.length > 10 ? ", …" : ""}. knip does not analyse ignored files, so the gate cannot see whether they or their exports are used. Fix: remove the .gitignore rule that matches them, or add a "!path" exception after it, so knip analyses them. Exemption: a file knip must not analyse goes into "ignore" (or, if it runs on its own, "entry") in the knip configuration, which the owner reviews.`,
    );
  }
  if (errors.length > 0) {
    errors.push(
      `Only findings this change adds fail; the ${head.length - added.length} that ${at} already has are tolerated, and a file git sees as renamed keeps its findings. See ${UNUSED_DOCS}`,
    );
  }
  return { ok: errors.length === 0, errors, notes, summary };
}
