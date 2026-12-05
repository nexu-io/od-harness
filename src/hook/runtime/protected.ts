import { lstatSync, readdirSync } from "node:fs";
import path from "node:path";
import {
  classifyProtectedPath,
  isCaseInsensitivePlatform,
  matchGlob,
  normalizePath,
} from "../paths.ts";
import type { PlatformKind } from "../types.ts";
import { stamp, type FileStamp } from "./fingerprints.ts";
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

function walk(io: HookIO, file: string, visit: (file: string) => void): void {
  io.remaining();
  try {
    const stat = lstatSync(file);
    visit(file);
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

export function protectedSnapshot(io: HookIO, repo: Repository, platform: PlatformKind): Snapshot {
  const { root, config } = repo;
  const insensitive = isCaseInsensitivePlatform(platform);
  const snapshot: Snapshot = Object.create(null) as Snapshot;
  const add = (file: string, key: string): void => {
    const value = stamp(io, file);
    if (!value) return;
    const actual = canonicalPath(file);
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
  const metadata = new Set<string>();
  for (const option of ["--git-dir", "--git-common-dir"]) {
    const directory = io.git(root, ["rev-parse", "--path-format=absolute", option])?.trimEnd();
    if (!directory || metadata.has(directory)) continue;
    metadata.add(directory);
    const label = option === "--git-dir" ? ".git" : "common Git directory";
    for (const item of ["config", "config.worktree", "hooks", "info", "attributes"]) {
      const entry = path.join(directory, item);
      walk(io, entry, (file) =>
        add(file, `${label}/${path.relative(directory, file).split(path.sep).join("/")}`),
      );
    }
  }

  const listed = (
    io.git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]) ?? ""
  )
    .split("\0")
    .filter(Boolean);
  const modules = new Set([path.join(root, "node_modules")]);
  for (const file of listed) {
    if (path.basename(file) === "package.json")
      modules.add(path.join(root, path.dirname(file), "node_modules"));
  }
  for (const dir of modules) {
    const install = path.join(dir, "@opendesignai/harness");
    walk(io, install, visit);
    const actual = canonicalPath(install);
    if (actual !== install) {
      const alias = path.relative(root, install).split(path.sep).join("/");
      walk(io, actual, (file) => {
        const relative = path.relative(actual, file).split(path.sep).join("/");
        add(file, relative ? `${alias}/${relative}` : alias);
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
