import { createHash } from "node:crypto";
import { lstatSync, readdirSync, type Stats } from "node:fs";
import path from "node:path";
import {
  classifyProtectedPath,
  isCaseInsensitivePlatform,
  matchGlob,
  normalizePath,
} from "../paths.ts";
import type { PlatformKind } from "../types.ts";
import { stamp, type FileStamp } from "./fingerprints.ts";
import { configEntries } from "./git-config.ts";
import { canonicalPath, type HookIO, missing } from "./io.ts";
import type { Repository } from "./repository.ts";

type Snapshot = Record<string, FileStamp>;

const FILES = [
  "oxlint-suppressions.json",
  ".harness/size-baseline.json",
  ".codex/hooks.json",
  ".codex/rules/od-harness.rules",
  ".agents/hooks.json",
];

function walk(io: HookIO, file: string, visit: (file: string, stat: Stats) => void): void {
  io.remaining();
  try {
    const stat = lstatSync(file);
    visit(file, stat);
    if (stat.isDirectory()) {
      for (const entry of readdirSync(file)) walk(io, path.join(file, entry), visit);
    }
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

function protectionPrefix(pattern: string): string {
  const parts = normalizePath(pattern).split("/");
  const wildcard = parts.findIndex((component) => /[*?]/.test(component));
  return (wildcard === -1 ? parts : parts.slice(0, wildcard)).join("/");
}

const BRANCH_TRACKING_CONFIG = /^branch\..+\.(?:remote|merge|vscode-merge-base|description|base)$/;

function gitConfigStamp(io: HookIO, root: string, file: string): FileStamp | null {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  const actual = canonicalPath(file);
  if (!lstatSync(actual, { throwIfNoEntry: false })?.isFile()) return stamp(io, file);
  const contents = io.git(
    root,
    ["config", "--file", actual, "--no-includes", "--null", "--list"],
    [3, 128],
  );
  if (contents === null) return stamp(io, actual);
  const entries = configEntries(contents).filter(([key]) => !BRANCH_TRACKING_CONFIG.test(key));
  const link = actual === file ? null : stamp(io, file)?.hash;
  if (!link && entries.length === 0) return null;
  const hash = createHash("sha256")
    .update(JSON.stringify([link, entries]))
    .digest("hex");
  return { size: entries.length, mtime: 0, hash };
}

/**
 * Package manifests that may sit next to an installed harness. With the worktree's untracked files
 * from `worktreeStatus`, only the index is listed for tracked manifests, which avoids a second
 * scan of the working tree. No pathspec is used, so `GIT_*_PATHSPECS` cannot narrow the list.
 */
function manifests(io: HookIO, root: string, untracked?: readonly string[]): string[] {
  const listed =
    untracked === undefined
      ? (
          io.git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]) ?? ""
        ).split("\0")
      : [...(io.git(root, ["ls-files", "-z", "--cached"]) ?? "").split("\0"), ...untracked];
  return listed.filter((file) => path.posix.basename(file) === "package.json");
}

function gitDirectories(io: HookIO, root: string): [string, string] {
  const args = ["rev-parse", "--path-format=absolute"];
  const output = io.git(root, [...args, "--git-dir", "--git-common-dir"]);
  const invalid = "Invalid Git directory output";
  if (!output?.endsWith("\n")) throw new Error(invalid);
  const lines = output.slice(0, -1).split("\n");
  let [local, common] = lines;
  if (lines.length > 2) {
    // rev-parse has no NUL delimiter for paths. Only ambiguous names need separate reads.
    const first = io.git(root, [...args, "--git-dir"]);
    const second = io.git(root, [...args, "--git-common-dir"]);
    if (!first?.endsWith("\n") || !second?.endsWith("\n") || first + second !== output)
      throw new Error(invalid);
    local = first.slice(0, -1);
    common = second.slice(0, -1);
  }
  if (!local || !common || !path.isAbsolute(local) || !path.isAbsolute(common))
    throw new Error(invalid);
  return [local, common];
}

export function protectedSnapshot(
  io: HookIO,
  repo: Repository,
  platform: PlatformKind,
  untracked?: readonly string[],
): Snapshot {
  const { root, config } = repo;
  const insensitive = isCaseInsensitivePlatform(platform);
  const snapshot: Snapshot = Object.create(null) as Snapshot;
  const add = (file: string, key: string, canonicalTreeStat?: Stats): void => {
    const value = stamp(io, file, canonicalTreeStat);
    if (!value) return;
    // A walk from a canonical root only descends through real directories.
    const actual =
      canonicalTreeStat && !canonicalTreeStat.isSymbolicLink() ? file : canonicalPath(file);
    const target = actual === file ? null : stamp(io, actual);
    snapshot[key] = target ? { ...value, hash: `${value.hash}:${target.hash}` } : value;
  };
  const visit = (file: string): void => {
    const key = path.relative(root, file).split(path.sep).join("/");
    if (classifyProtectedPath(key, config, { caseInsensitive: insensitive }).kind === "D") {
      add(file, key);
    }
  };
  for (const file of FILES) visit(path.join(root, file));
  for (const item of [".agents/rules", ".agents/skills", ".claude/skills"]) {
    const dir = path.join(root, item);
    try {
      for (const entry of readdirSync(dir)) {
        if (entry.toLowerCase().startsWith("od-")) walk(io, path.join(dir, entry), visit);
      }
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
  const dotGit = path.join(root, ".git");
  if (!lstatSync(dotGit).isDirectory()) visit(dotGit);

  // Git updates its index, refs, object store and reflogs during ordinary commits and checkouts.
  const [local, common] = gitDirectories(io, root);
  for (const directory of new Set([local, common])) {
    const label = directory === local ? ".git" : "common Git directory";
    for (const item of ["config", "config.worktree"]) {
      const value = gitConfigStamp(io, root, path.join(directory, item));
      if (value) snapshot[`${label}/${item}`] = value;
    }
    for (const item of ["hooks", "info", "attributes"]) {
      const entry = path.join(directory, item);
      walk(io, entry, (file) =>
        add(file, `${label}/${path.relative(directory, file).split(path.sep).join("/")}`),
      );
    }
  }

  const modules = new Set([path.join(root, "node_modules")]);
  for (const file of manifests(io, root, untracked))
    modules.add(path.join(root, path.dirname(file), "node_modules"));
  for (const dir of modules) {
    const install = path.join(dir, "@opendesignai/harness");
    walk(io, install, visit);
    const actual = canonicalPath(install);
    if (actual !== install) {
      const alias = path.relative(root, install).split(path.sep).join("/");
      walk(io, actual, (file, stat) => {
        const relative = path.relative(actual, file).split(path.sep).join("/");
        add(file, relative ? `${alias}/${relative}` : alias, stat);
      });
    }
    const store = path.join(dir, ".pnpm");
    try {
      for (const entry of readdirSync(store)) {
        if (entry.startsWith("@opendesignai+harness@")) walk(io, path.join(store, entry), visit);
      }
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
  for (const pattern of config.denyFiles ?? []) {
    const prefix = protectionPrefix(pattern);
    if (path.isAbsolute(prefix) || prefix.startsWith("..") || prefix === ".git") continue;
    walk(io, path.join(root, prefix), (file) => {
      const key = path.relative(root, file).split(path.sep).join("/");
      if (matchGlob(key, pattern, insensitive)) add(file, key);
    });
  }
  return snapshot;
}

export function changedProtected(before: Snapshot, after: Snapshot): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
    (file) => before[file]?.hash !== after[file]?.hash,
  );
}
