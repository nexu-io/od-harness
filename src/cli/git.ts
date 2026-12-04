import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { childEnv } from "./child-env.ts";

export class UsageError extends Error {
  override name = "UsageError";
}

/** A check could not run (a tool failed or printed no report): exit code 2, without usage text. */
export class EnvironmentError extends Error {
  override name = "EnvironmentError";
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}

/** Tracked files plus untracked files that are not ignored, repo-relative with forward slashes. */
export function listFiles(cwd: string): string[] {
  return git(cwd, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"])
    .split("\0")
    .filter(Boolean);
}

export function resolveRef(cwd: string, ref: string): string {
  const result = spawnSync("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
    cwd,
    encoding: "utf8",
  });
  if (result.status !== 0) {
    throw new UsageError(
      `cannot resolve base ref "${ref}". In CI, check out with full history (fetch-depth: 0) or fetch the base commit first.`,
    );
  }
  return result.stdout.trim();
}

/** `<commit>:<path>` with the path read relative to the working directory, like the working tree. */
function revPath(commit: string, file: string): string {
  return `${commit}:${file.startsWith("./") || file.startsWith("../") ? file : `./${file}`}`;
}

/**
 * Contents of `file` (relative to `cwd`) at `commit`, or null when the file does not exist there.
 */
export function showFile(cwd: string, commit: string, file: string): string | null {
  const result = spawnSync("git", ["show", revPath(commit, file)], {
    cwd,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  return result.status === 0 ? result.stdout : null;
}

/** Files under `cwd` at `commit`, relative to `cwd` with forward slashes (like `listFiles`). */
export function listFilesAt(cwd: string, commit: string): Set<string> {
  return new Set(
    git(cwd, ["ls-tree", "-r", "--name-only", "-z", commit]).split("\0").filter(Boolean),
  );
}

/**
 * Files git sees as renamed between `commit` and the working tree (tracked and staged files;
 * untracked files are not compared), as new path → old path relative to `cwd`.
 */
export function renamesSince(cwd: string, commit: string): Map<string, string> {
  const fields = git(cwd, [
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--name-status",
    "-z",
    "--find-renames",
    "--relative",
    commit,
    "--",
  ]).split("\0");
  const renames = new Map<string, string>();
  for (let i = 0; i < fields.length;) {
    const status = fields[i++] ?? "";
    if (status === "") break;
    if (status.startsWith("R") || status.startsWith("C")) {
      const from = fields[i++] ?? "";
      const to = fields[i++] ?? "";
      if (status.startsWith("R")) renames.set(to, from);
    } else {
      i++;
    }
  }
  return renames;
}

/**
 * The similarity (percent of content) at which a declared baseline move counts as a move. Below
 * git's default of 50%, so a move that was also heavily edited still counts; an unrelated file
 * stays far below it.
 */
export const MOVE_SIMILARITY = 30;

/**
 * Whether git pairs `from` at `commit` with `to` in the working tree as a rename of at least
 * MOVE_SIMILARITY percent, comparing these two paths only (both relative to `cwd`). `to` must be
 * tracked: committed or staged (`git mv`, `git add`).
 */
export function pairsAsRename(cwd: string, commit: string, from: string, to: string): boolean {
  const fields = git(cwd, [
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--name-status",
    "-z",
    `--find-renames=${MOVE_SIMILARITY}%`,
    "-l0",
    "--relative",
    commit,
    "--",
    `:(literal)${from}`,
    `:(literal)${to}`,
  ]).split("\0");
  for (let i = 0; i < fields.length;) {
    const status = fields[i++] ?? "";
    if (status === "") break;
    if (!status.startsWith("R") && !status.startsWith("C")) {
      i++;
      continue;
    }
    const [source, target] = [fields[i++], fields[i++]];
    if (status.startsWith("R") && source === from && target === to) return true;
  }
  return false;
}

export interface Checkout {
  /** The directory that corresponds to `cwd` in the checked-out commit. */
  dir: string;
  /** The repository root of the checkout. */
  root: string;
  /** The repository root of the working tree. */
  top: string;
  cleanup(): void;
}

/**
 * Check `commit` out into a temporary directory without touching the repository: a temporary
 * index file is filled from the commit and written out with `checkout-index`. No hooks run and
 * Git LFS objects stay pointers.
 */
export function checkoutCommit(cwd: string, commit: string): Checkout {
  const top = git(cwd, ["rev-parse", "--show-toplevel"]).trim();
  const prefix = git(cwd, ["rev-parse", "--show-prefix"]).trim();
  const temp = mkdtempSync(path.join(tmpdir(), "od-harness-base-"));
  const root = path.join(temp, "tree");
  const env = childEnv({ GIT_INDEX_FILE: path.join(temp, "index"), GIT_LFS_SKIP_SMUDGE: "1" });
  const cleanup = (): void => rmSync(temp, { recursive: true, force: true });
  try {
    execFileSync("git", ["read-tree", commit], { cwd: top, env, stdio: "pipe" });
    execFileSync("git", ["checkout-index", "--all", "--force", `--prefix=${root}/`], {
      cwd: top,
      env,
      stdio: "pipe",
    });
  } catch (error) {
    cleanup();
    throw error;
  }
  return { dir: path.join(root, prefix), root, top, cleanup };
}

/** Directories (repository-relative, "" for the root) that hold a tracked package.json. */
export function packageDirs(top: string): string[] {
  return git(top, ["ls-files", "-z", "--", ":(glob)**/package.json"])
    .split("\0")
    .filter(Boolean)
    .map((file) => path.posix.dirname(file))
    .map((dir) => (dir === "." ? "" : dir));
}

/**
 * Lines matching the extended regular expression `pattern`, per file under `cwd` (tracked files
 * and untracked ones that are not ignored), limited to `pathspecs`; at `commit` when given, else
 * in the working tree.
 */
export function grepCount(
  cwd: string,
  pattern: string,
  pathspecs: string[],
  commit?: string,
): Map<string, number> {
  const args = ["grep", "-I", "-c", "-z", "--extended-regexp", "-e", pattern];
  const result = spawnSync(
    "git",
    [...args, ...(commit === undefined ? ["--untracked"] : [commit]), "--", ...pathspecs],
    { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
  );
  // Exit 1: no match.
  if (result.status !== 0 && result.status !== 1) {
    throw new EnvironmentError(`git grep failed: ${result.stderr.trim()}`);
  }
  const counts = new Map<string, number>();
  for (const line of result.stdout.split("\n")) {
    const [file, count] = line.split("\0");
    if (!file || count === undefined) continue;
    const name =
      commit !== undefined && file.startsWith(`${commit}:`) ? file.slice(commit.length + 1) : file;
    counts.set(name, Number(count));
  }
  return counts;
}

const C_ESCAPES: Record<string, number> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  '"': 34,
  "\\": 92,
};

/**
 * A C-quoted path from git ("a\"b", "a\tb", "\303\244"): git quotes paths with control
 * characters, quotes or backslashes, and writes bytes as octal escapes (UTF-8).
 */
function unquote(quoted: string): string {
  const bytes: number[] = [];
  let i = 1;
  while (i < quoted.length && quoted[i] !== '"') {
    if (quoted[i] === "\\") {
      const octal = /^[0-7]{3}/.exec(quoted.slice(i + 1, i + 4));
      if (octal) {
        bytes.push(Number.parseInt(octal[0], 8));
        i += 4;
      } else {
        const next = quoted[i + 1] ?? "";
        bytes.push(C_ESCAPES[next] ?? next.charCodeAt(0));
        i += 2;
      }
      continue;
    }
    const char = String.fromCodePoint(quoted.codePointAt(i) ?? 0);
    bytes.push(...Buffer.from(char, "utf8"));
    i += char.length;
  }
  return Buffer.from(bytes).toString("utf8");
}

/**
 * The path of a `--- ` or `+++ ` diff header: C-quoted when it has special characters; otherwise
 * as is, except for the TAB git appends to a path that contains a space.
 */
function headerPath(text: string): string {
  if (text.startsWith('"')) return unquote(text);
  return text.endsWith("\t") ? text.slice(0, -1) : text;
}

/**
 * Lines that the working tree adds or changes relative to `commit`, per file relative to `cwd`
 * (1-based, inclusive ranges). Renames are followed, so a moved file only counts its edited
 * lines; untracked files count whole.
 */
export function changedLines(cwd: string, commit: string): Map<string, [number, number][]> {
  const diff = git(cwd, [
    "-c",
    "core.quotePath=false",
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--no-prefix",
    "--unified=0",
    "--find-renames",
    "--relative",
    commit,
    "--",
  ]);
  const changed = new Map<string, [number, number][]>();
  let current: [number, number][] | null = null;
  // A file's header runs from `diff --git` to its first hunk; only there is `+++ ` a header; in a
  // hunk it is an added line that starts with "++". Hunk lines start with "+", "-", " " or "\",
  // so neither `diff --git` nor `@@ ` can be one.
  let header = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      header = true;
      current = null;
    } else if (header && line.startsWith("+++ ")) {
      const file = headerPath(line.slice(4));
      current = file === "/dev/null" ? null : [];
      if (current) changed.set(file, current);
    } else if (line.startsWith("@@ ")) {
      header = false;
      if (!current) continue;
      const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
      const start = Number(match?.[1] ?? 0);
      const count = match?.[2] === undefined ? 1 : Number(match[2]);
      if (count > 0) current.push([start, start + count - 1]);
    }
  }
  const untracked = git(cwd, ["ls-files", "-z", "--others", "--exclude-standard"]);
  for (const file of untracked.split("\0").filter(Boolean)) {
    changed.set(file, [[1, Number.MAX_SAFE_INTEGER]]);
  }
  return changed;
}
