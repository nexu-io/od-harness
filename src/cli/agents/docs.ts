import { spawnSync } from "node:child_process";
import path from "node:path";
import plugin from "../../plugin/index.ts";
import { compilePathPatterns } from "../../plugin/utils/paths.ts";
import { HARNESS_CONFIG, HarnessConfigError, readHarnessSettings } from "../config.ts";
import type { DiagnosticReport } from "../diagnostic.ts";
import { EnvironmentError, listFiles } from "../git.ts";
import {
  AGENTS,
  agentExclusion,
  ancestors,
  exactPathExists,
  fileInfo,
  instructionFiles,
  objectSetting,
  readDocument,
  readPackage,
  repositoryRoot,
} from "./files.ts";
import { inRepo, localTarget, references, type Reference } from "./references.ts";

const GLOB = /[*?[]/;
const DOCS = "https://github.com/nexu-io/od-harness/blob/main/docs/agents.md";

interface Finding {
  file: string;
  line: number;
  kind: Reference["kind"];
  target: string;
  message: string;
  fix: string;
}

type AgentDiagnostic = DiagnosticReport["diagnostics"][number];

export function agentDiagnostics(
  findings: ReadonlyArray<Omit<Finding, "kind"> & { kind: string }>,
): AgentDiagnostic[] {
  return findings.map(({ file, line, kind, target, message, fix }) => ({
    file,
    line,
    kind,
    message: `${target}: ${message}`,
    fix,
    docs: DOCS,
  }));
}

const FIXES = {
  path: "Update the reference to a repository path with the spelling Git lists.",
  script: "Use a script defined in the nearest package.json or add the referenced script there.",
  rule: "Replace the rule ID with the ID of the intended rule in the installed od-harness version.",
  link: "Update the link destination to an existing path relative to this document or use a repository-root path starting with /.",
  import: "Update the import to an existing file relative to this document.",
} satisfies Record<Reference["kind"], string>;

interface DocsResult {
  ok: boolean;
  checked: number;
  findings: Finding[];
}

function ignoreSetting(settings: Record<string, unknown>): (target: string) => boolean {
  const setting = objectSetting(settings.agentsDocs, "agentsDocs").ignore;
  if (setting === undefined) return () => false;
  if (!Array.isArray(setting) || !setting.every((item) => typeof item === "string")) {
    throw new HarnessConfigError(
      `${HARNESS_CONFIG}: agentsDocs.ignore must be an array of reference patterns.`,
    );
  }
  return compilePathPatterns(setting);
}

function candidates(file: string, value: string): string[] {
  return [...new Set([inRepo(".", value), inRepo(path.posix.dirname(file), value)])].filter(
    (target): target is string => target !== undefined,
  );
}

function ignoredPaths(cwd: string, targets: Set<string>): Set<string> {
  const links = new Map<string, boolean>();
  function isLink(file: string): boolean {
    const cached = links.get(file);
    if (cached !== undefined) return cached;
    const linked = fileInfo(path.join(cwd, file))?.isSymbolicLink() ?? false;
    links.set(file, linked);
    return linked;
  }
  const paths = [...targets].filter((target) => {
    const bare = target.replace(/\/$/, "");
    const parents = ancestors(bare).toReversed();
    if (target.endsWith("/")) parents.push(bare);
    return !parents.some(isLink);
  });
  if (paths.length === 0) return new Set();
  // A ./ prefix keeps Git from interpreting a leading colon as pathspec magic.
  const result = spawnSync("git", ["check-ignore", "--no-index", "-z", "--stdin"], {
    cwd,
    input: paths.map((target) => `./${target}\0`).join(""),
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.status !== 0 && result.status !== 1) {
    throw new EnvironmentError(`git check-ignore failed (${result.error ?? result.stderr}).`);
  }
  return new Set(
    result.stdout
      .split("\0")
      .filter(Boolean)
      .map((target) => target.slice(2)),
  );
}

function trackedFiles(cwd: string): string[] {
  const result = spawnSync("git", ["ls-files", "--cached", "-z"], {
    cwd,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new EnvironmentError(`git ls-files failed (${result.error ?? result.stderr}).`);
  }
  return result.stdout.split("\0").filter(Boolean);
}

interface DocReference extends Reference {
  file: string;
}

function instructionReferences(
  cwd: string,
  files: string[],
  settings: Record<string, unknown>,
): { checked: number; all: DocReference[] } {
  const ignore = ignoreSetting(settings);
  const excluded = agentExclusion(objectSetting(settings.agents, "agents"));
  const all: DocReference[] = [];
  let checked = 0;
  for (const file of instructionFiles(files, excluded)) {
    const text = readDocument(cwd, file);
    if (text === undefined) continue;
    checked++;
    for (const reference of references(text, file === AGENTS)) {
      if (!ignore(reference.target) && !ignore(reference.value)) all.push({ ...reference, file });
    }
  }
  return { checked, all };
}

export function instructionPathsChanged(cwd: string, changed: string[], paths: string[]): boolean {
  const triggers = ["AGENTS.md", "CLAUDE.md", "SKILL.md", "package.json", ".gitignore"];
  if (
    changed.some(
      compilePathPatterns([...triggers.map((name) => `**/${name}`), HARNESS_CONFIG, ...paths]),
    )
  ) {
    return true;
  }
  if (changed.length === 0) return false;

  const root = repositoryRoot(cwd);
  const { all } = instructionReferences(root, listFiles(root), readHarnessSettings(root));
  const names = new Set(changed.map((file) => path.posix.basename(file)));
  return all.some(({ file, kind, value }) => {
    if (kind === "script" || kind === "rule") return false;
    if (kind === "path" && names.has(value)) return true;
    const targets = kind === "path" ? candidates(file, value) : [localTarget(file, value)];
    return targets.some((target) => {
      if (target === undefined) return false;
      const matches = compilePathPatterns([target, `${target}/**`]);
      return changed.some(
        (entry) =>
          matches(entry) ||
          (kind === "path" &&
            target.includes("[") &&
            (path.posix.matchesGlob(entry, target) ||
              path.posix.matchesGlob(entry, `${target}/**`))),
      );
    });
  });
}

export function runAgentsDocs({ cwd: directory }: { cwd: string }): DocsResult {
  const cwd = repositoryRoot(directory);
  const settings = readHarnessSettings(cwd);
  const files = [...new Set(listFiles(cwd))];
  const tracked = trackedFiles(cwd);
  const basename = new Map<string, string[]>();
  const known = new Set(files);
  for (const file of files) {
    const name = path.posix.basename(file);
    const matches = basename.get(name) ?? [];
    matches.push(file);
    basename.set(name, matches);
    for (const parent of ancestors(file)) known.add(parent);
  }
  const knownLowercase = new Set([...known].map((file) => file.toLowerCase()));
  const trackedLowercase = new Set(tracked.map((file) => file.toLowerCase()));
  const { checked, all } = instructionReferences(cwd, files, settings);

  const ignoreTargets = new Set<string>();
  for (const { kind, value, file } of all) {
    if (kind !== "path") continue;
    for (const candidate of candidates(file, value)) {
      ignoreTargets.add(value.endsWith("/") ? `${candidate}/` : candidate);
    }
  }
  const ignored = ignoredPaths(cwd, ignoreTargets);
  const manifests = new Map<string, Record<string, unknown>>();
  let presentTracked: string[] | undefined;
  let trackedDirectories: string[] | undefined;
  const exact = exactPathExists(cwd);
  function exists(file: string): boolean {
    const name = file.replace(/\/$/, "");
    return (known.has(name) || !trackedLowercase.has(name.toLowerCase())) && exact(file);
  }

  function checkPath(file: string, value: string): string | undefined {
    const paths = candidates(file, value);
    if (paths.length === 0) return;
    const isDirectory = value.endsWith("/");
    if (paths.some((candidate) => ignored.has(isDirectory ? `${candidate}/` : candidate))) return;
    const name = value.replace(/\/$/, "");
    if (!GLOB.test(name)) {
      const suffix = isDirectory ? "/" : "";
      if (paths.some((candidate) => exists(candidate + suffix))) return;
      if (!name.includes("/")) {
        if (!isDirectory && basename.get(name)?.some(exists)) return;
        return "Basename not found anywhere in the repository.";
      }
    } else {
      presentTracked ??= tracked.filter(exists);
      const entries = isDirectory
        ? (trackedDirectories ??= [...new Set(presentTracked.flatMap(ancestors))])
        : presentTracked;
      const patterns = paths.map((candidate) =>
        !isDirectory && candidate.endsWith("/**") ? `${candidate}/*` : candidate,
      );
      const simple = compilePathPatterns(patterns.filter((pattern) => !pattern.includes("[")));
      const characterClasses = patterns.filter((pattern) => pattern.includes("["));
      if (
        entries.some(
          (entry) =>
            simple(entry) ||
            characterClasses.some((pattern) => path.posix.matchesGlob(entry, pattern)),
        )
      )
        return;
    }
    const first = name.split("/", 1)[0] ?? "";
    if (
      !GLOB.test(first) &&
      !candidates(file, first).some(
        (target) => knownLowercase.has(target.toLowerCase()) || exists(target),
      )
    )
      return;
    return GLOB.test(name) ? "No tracked file matches this path." : "Path does not exist.";
  }

  function checkScript(file: string, value: string): string | undefined {
    const manifest = ancestors(file)
      .map((parent) => path.posix.join(parent, "package.json"))
      .find(exists);
    if (manifest === undefined) return "No package.json found for this script.";
    const pkg = manifests.get(manifest) ?? readPackage(cwd, manifest);
    manifests.set(manifest, pkg);
    const scripts = pkg.scripts;
    if (
      scripts &&
      typeof scripts === "object" &&
      Object.hasOwn(scripts, value) &&
      typeof (scripts as Record<string, unknown>)[value] === "string"
    )
      return;
    return `Script "${value}" is missing from ${manifest}.`;
  }

  function problem({ kind, file, value }: DocReference): string | undefined {
    if (kind === "path") return checkPath(file, value);
    if (kind === "script") return checkScript(file, value);
    if (kind === "rule") {
      return Object.hasOwn(plugin.rules, value.slice(3))
        ? undefined
        : "Unknown od-harness rule ID.";
    }
    const target = localTarget(file, value);
    return target !== undefined && exists(target)
      ? undefined
      : "Target does not exist in the repository.";
  }

  const findings: Finding[] = [];
  for (const reference of all) {
    const message = problem(reference);
    if (!message) continue;
    const { file, line, target, kind } = reference;
    findings.push({ file, line, kind, target, message, fix: FIXES[kind] });
  }
  return { ok: findings.length === 0, checked, findings };
}
