import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { childEnv, inCI } from "./child-env.ts";

export class UsageError extends Error {
  override name = "UsageError";
}

/**
 * A check could not run: not inside a git work tree, git or another tool failed or printed no
 * report, or a file it reads (a baseline) is malformed. Exit code 2 with one line, without usage
 * text.
 */
export class EnvironmentError extends Error {
  override name = "EnvironmentError";
}

/** One line on why `git <args>` failed: git is missing, or the first line it printed. */
function gitFailure(args: string[], error: unknown): string {
  const { code, status, stderr } = error as { code?: string; status?: number; stderr?: unknown };
  if (code === "ENOENT") return "git is not installed or not on PATH";
  const said = String(stderr ?? "")
    .split("\n")
    .map((line) => line.trim())
    .find(Boolean);
  return `git ${args[0] ?? ""} failed (exit ${status ?? "?"})${said ? `: ${said}` : ""}`;
}

function git(cwd: string, args: string[]): string {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    throw new EnvironmentError(gitFailure(args, error));
  }
}

/** Fails with an EnvironmentError unless `cwd` is inside a git work tree. */
export function requireWorkTree(cwd: string): void {
  const result = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], {
    cwd,
    encoding: "utf8",
  });
  if (result.error) throw new EnvironmentError(gitFailure(["rev-parse"], result.error));
  if (result.status === 0 && result.stdout.trim() === "false") {
    throw new EnvironmentError(
      "not inside a git work tree (in a .git directory or a bare repository). Run od-harness from the root of a git checkout.",
    );
  }
  if (result.status !== 0 || result.stdout.trim() !== "true") {
    const said = gitFailure(["rev-parse"], result);
    throw new EnvironmentError(
      `not inside a git work tree (${said}). Run od-harness from the root of a git checkout.`,
    );
  }
}

export function isCleanWorkTree(cwd: string): boolean {
  return (
    git(cwd, ["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"]) ===
    ""
  );
}

export function repositoryRoot(cwd: string): string {
  return git(cwd, ["rev-parse", "--show-toplevel"]).replace(/\r?\n$/, "");
}

/** The working directory's prefix in paths relative to the repository root. */
export function repositoryPrefix(cwd: string): string {
  return git(cwd, ["rev-parse", "--show-prefix"]).replace(/\r?\n$/, "");
}

export function commonGitDir(cwd: string): string {
  return git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).replace(
    /\r?\n$/,
    "",
  );
}

/**
 * Tracked files plus untracked files that are not ignored, relative to `cwd` with forward
 * slashes, limited to `pathspecs` when given.
 */
export function listFiles(cwd: string, pathspecs: string[] = []): string[] {
  return git(cwd, [
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
    "--",
    ...pathspecs,
  ])
    .split("\0")
    .filter(Boolean);
}

/** Ignored paths, including directory entries with a trailing slash and possibly their children. */
export function ignoredPaths(cwd: string): string[] {
  return git(cwd, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"])
    .split("\0")
    .filter(Boolean);
}

/**
 * Paths, relative to the repository root, that the working tree adds, changes, deletes or moves
 * relative to `commit` anywhere in the repository (a move counts under both paths), plus untracked
 * files that are not ignored.
 */
export function changedPaths(cwd: string, commit: string): string[] {
  const top = git(cwd, ["rev-parse", "--show-toplevel"]).trim();
  const diff = git(top, ["diff", "--name-only", "-z", "--no-renames", commit, "--"]);
  const untracked = git(top, ["ls-files", "-z", "--others", "--exclude-standard"]);
  return `${diff}\0${untracked}`.split("\0").filter(Boolean);
}

/**
 * Paths, relative to `cwd`, that the working tree adds, changes, deletes or moves relative to
 * `commit` (a move counts under both paths), plus untracked files that are not ignored.
 */
export function changedFiles(cwd: string, commit: string, asText = false): string[] {
  const diff = git(cwd, [
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    ...(asText ? ["--text"] : []),
    "--name-only",
    "-z",
    "--no-renames",
    "--relative",
    commit,
    "--",
  ]);
  const untracked = git(cwd, ["ls-files", "-z", "--others", "--exclude-standard"]);
  return `${diff}\0${untracked}`.split("\0").filter(Boolean);
}

/**
 * Tracked files that ignore rules exclude, relative to `cwd`, limited to `pathspecs`: the rules
 * of .gitignore files, .git/info/exclude and core.excludesFile, or with `perDirectory` only those
 * of the files with that name in each directory (for example `.ignore`).
 */
export function ignoredTrackedFiles(
  cwd: string,
  pathspecs: string[],
  perDirectory?: string,
): string[] {
  const exclude =
    perDirectory === undefined ? "--exclude-standard" : `--exclude-per-directory=${perDirectory}`;
  return git(cwd, ["ls-files", "-z", "--cached", "--ignored", exclude, "--", ...pathspecs])
    .split("\0")
    .filter(Boolean);
}

export function resolveRef(cwd: string, ref: string): string {
  const result = spawnSync(
    "git",
    ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`],
    {
      cwd,
      encoding: "utf8",
    },
  );
  if (result.status !== 0) {
    throw new EnvironmentError(
      `cannot resolve base ref ${JSON.stringify(ref)}. In CI, check out with full history (fetch-depth: 0) or fetch the base commit first.`,
    );
  }
  return result.stdout.trim();
}

function readGitRef(cwd: string, args: string[], absent: number): string | null {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status === absent) return null;
  if (result.status !== 0) throw new EnvironmentError(gitFailure(args, result.error ?? result));
  return result.stdout;
}

/** Local checks need the commit where HEAD diverged from the selected base. */
export function mergeBase(cwd: string, ref: string, read: typeof readGitRef = readGitRef): string {
  const sha = read(
    cwd,
    ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`],
    1,
  );
  if (!sha) {
    const branch = /^origin\/([a-z0-9_./][a-z0-9_./-]*)$/i.exec(ref)?.[1];
    const fetch = branch ? `git fetch origin ${branch}:refs/remotes/origin/${branch}` : "git fetch";
    throw new EnvironmentError(
      `cannot resolve ${JSON.stringify(ref)}. Run \`${fetch}\` or select an available base commit from this branch's history.`,
    );
  }
  return sharedAncestor(cwd, sha.trim(), ref, read);
}

function sharedAncestor(cwd: string, sha: string, ref: string, read = readGitRef): string {
  const commit = read(cwd, ["merge-base", "HEAD", sha], 1)?.trim();
  if (!commit) {
    throw new EnvironmentError(
      `no merge base with ${JSON.stringify(ref)}. In a shallow clone, run \`git fetch --unshallow\`. For unrelated histories, select the intended base from this branch's history.`,
    );
  }
  return commit;
}

/**
 * A GitHub PR merge ref can be rebuilt on a newer target than the event base.
 * Only advance that exact event SHA on the matching synthetic merge. A feature
 * branch merging main has the opposite parent order and must keep its own edits.
 */
function eventTarget(cwd: string, sha: string): string {
  const env = childEnv({});
  if (
    env.GITHUB_ACTIONS !== "true" ||
    env.GITHUB_EVENT_NAME !== "pull_request" ||
    !/^refs\/pull\/\d+\/merge$/.test(env.GITHUB_REF ?? "") ||
    !env.GITHUB_EVENT_PATH
  )
    return sha;

  const [head, target, topic, extra] = git(cwd, ["rev-list", "--parents", "-1", "HEAD"])
    .trim()
    .split(" ");
  if (head !== env.GITHUB_SHA || !target || !topic || extra || sha === target) return sha;
  let pr: { base?: { sha?: string }; head?: { sha?: string } } | undefined;
  try {
    pr = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")).pull_request;
  } catch {
    throw new EnvironmentError(
      "Cannot read the GitHub pull request event to verify the comparison base.",
    );
  }
  if (pr?.base?.sha !== sha || pr.head?.sha !== topic) return sha;
  return readGitRef(cwd, ["merge-base", "--is-ancestor", sha, target], 1) === null ? sha : target;
}

/** A branch push replaces the previous tree, even when it rewinds or changes history. */
function isPushBase(cwd: string, sha: string): boolean {
  const env = childEnv({});
  // Tag workflows select their own comparison ref.
  if (
    env.GITHUB_ACTIONS !== "true" ||
    env.GITHUB_EVENT_NAME !== "push" ||
    env.GITHUB_REF?.startsWith("refs/tags/")
  )
    return false;

  let event: { before?: string; after?: string; ref?: string } | null;
  try {
    event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH ?? "", "utf8"));
  } catch {
    throw new EnvironmentError("Cannot read the GitHub push event to verify the comparison base.");
  }
  if (
    event?.before !== sha ||
    event.after !== env.GITHUB_SHA ||
    event.after !== resolveRef(cwd, "HEAD") ||
    !event.ref ||
    event.ref !== env.GITHUB_REF
  ) {
    throw new EnvironmentError(
      "Cannot verify the GitHub push. Check out the event head and pass the event before SHA as --base.",
    );
  }
  return true;
}

function distinctBase(cwd: string, commit: string): string {
  if (resolveRef(cwd, "HEAD") === commit) {
    throw new EnvironmentError(
      "The comparison base is HEAD. Fetch the intended base and pass a distinct commit SHA.",
    );
  }
  return commit;
}

// Git accepts HEAD@{date}, @{date} and @@{date}. Only the resolved revision can
// tell us whether a HEAD expression picked the checkout. A different commit may
// still have HEAD as its merge base, for example when checking an older release.
function checkHeadReference(cwd: string, ref: string, sha: string): void {
  const fromHead = /^(?:HEAD|@)(?:$|[~^])/i.test(ref);
  // The upstream, push and previous checkout shorthands select independent refs.
  const reflog = /^(?:HEAD|@)?@\{(?!(?:u|upstream|push|-\d+)\})/i.test(ref);
  if (fromHead || reflog) distinctBase(cwd, sha);
}

/** An explicit integration ref can contain HEAD. An implicit event base must be distinct. */
export function comparisonBase(
  cwd: string,
  ref: string,
  {
    exact,
    ci = inCI(),
    implicit,
    direct,
  }: { exact?: boolean | undefined; ci?: boolean; implicit?: boolean; direct?: boolean } = {},
): string {
  if (!ref.trim()) {
    throw new EnvironmentError(
      "No event base commit was supplied. Fetch the intended base and pass its SHA with --base.",
    );
  }
  const sha = resolveRef(cwd, ref);
  if (exact && sha !== ref.toLowerCase())
    throw new UsageError("--base-sha requires a full commit SHA");
  if (isPushBase(cwd, sha) || exact) return distinctBase(cwd, sha);
  const env = childEnv({});
  if (ci || env.HARNESS_BASE_REF === "HEAD") checkHeadReference(cwd, ref, sha);
  const commit = direct ? sha : sharedAncestor(cwd, eventTarget(cwd, sha), ref);
  // Bare size may inherit verify's explicit comparison only as the same full SHA.
  if (implicit && (ref !== commit || env.OD_HARNESS_VERIFY_BASE_SHA !== commit)) {
    return distinctBase(cwd, commit);
  }
  return commit;
}

/** Clones and unused compare the supplied commit directly, including a SHA pinned by verify. */
export function directGateBase(cwd: string, ref: string): string {
  const sha = resolveRef(cwd, ref);
  if (inCI()) checkHeadReference(cwd, ref, sha);
  return sha;
}

/** The local --merge-base flag must still validate CI input when used in a workflow. */
export function gateMergeBase(cwd: string, ref: string): string {
  return inCI() ? comparisonBase(cwd, ref) : mergeBase(cwd, ref);
}

/** `<commit>:<path>` with the path read relative to the working directory, like the working tree. */
function revPath(commit: string, file: string): string {
  return `${commit}:${file.startsWith("./") || file.startsWith("../") ? file : `./${file}`}`;
}

/**
 * Contents of `file` (relative to `cwd`) at `commit`, or null when the file does not exist there.
 */
export function showFile(cwd: string, commit: string, file: string): string | null {
  // A trailing slash makes ls-tree list children, even with literal pathspecs.
  if (file.endsWith("/")) {
    throw new EnvironmentError(`Expected a blob at ${JSON.stringify(revPath(commit, file))}.`);
  }
  // Only a successful tree lookup can prove absence. A missing blob also makes git show fail.
  const entry = git(cwd, ["--literal-pathspecs", "ls-tree", "-z", commit, "--", file]);
  if (!entry) return null;
  if (!/^\d+ blob /.test(entry)) {
    throw new EnvironmentError(`Expected a blob at ${JSON.stringify(revPath(commit, file))}.`);
  }
  return git(cwd, ["show", revPath(commit, file), "--"]);
}

/** Files under `cwd` at `commit`, relative to `cwd` with forward slashes (like `listFiles`). */
export function listFilesAt(cwd: string, commit: string): Set<string> {
  return new Set(
    git(cwd, ["ls-tree", "-r", "--name-only", "-z", commit]).split("\0").filter(Boolean),
  );
}

/** Regular files under cwd at the commit, keyed by path. Symlinks and gitlinks have other modes. */
export function regularBlobsAt(cwd: string, commit: string): Map<string, string> {
  const blobs = new Map<string, string>();
  for (const entry of git(cwd, ["ls-tree", "-r", "-z", commit]).split("\0")) {
    const match = /^100(?:644|755) blob ([0-9a-f]+)\t([\s\S]+)$/.exec(entry);
    if (match) blobs.set(match[2]!, match[1]!);
  }
  return blobs;
}

export function readBlob(cwd: string, oid: string): string {
  return git(cwd, ["cat-file", "blob", oid]);
}

/** Renames git reports between `commit` and the selected tree, new → old path. */
function renamePairs(
  cwd: string,
  commit: string,
  findRenames: string[],
  head?: string,
): Map<string, string> {
  const fields = git(cwd, [
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--name-status",
    "-z",
    ...findRenames,
    "--relative",
    commit,
    ...(head ? [head] : []),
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
 * Files Git sees as renamed between `commit` and `head` (defaulting to the working tree),
 * as new path → old path relative to `cwd`, without Git's limit on the number of files it
 * compares (`diff.renameLimit`).
 */
export function renamesSince(cwd: string, commit: string, head?: string): Map<string, string> {
  return renamePairs(cwd, commit, ["--find-renames", "-l0"], head);
}

/**
 * The similarity (percent of content) at which `size`, `ratchet`, and `baseline move` see a rename.
 * Below git's default of 50%, so a move that was also heavily edited still counts.
 */
export const MOVE_SIMILARITY = 30;

/**
 * Renames that carry size allowances or lint suppressions: files git sees as renamed between
 * `commit` and the working tree at MOVE_SIMILARITY percent or more, over the whole change
 * and without git's limit on the number of files it compares (`git diff -M30% -l0 <commit>`), as
 * new path → old path relative to `cwd`. Only tracked files count: committed or staged (`git mv`,
 * `git add`).
 */
export function movesSince(cwd: string, commit: string): Map<string, string> {
  return renamePairs(cwd, commit, [`--find-renames=${MOVE_SIMILARITY}%`, "-l0"]);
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
export function headerPath(text: string): string {
  if (text.startsWith('"')) return unquote(text);
  return text.endsWith("\t") ? text.slice(0, -1) : text;
}

/**
 * Lines that the working tree adds or changes relative to `commit`, in the files `pathspecs`
 * selects, per file relative to `cwd` (1-based, inclusive ranges). Renames are followed, so a
 * moved file only counts its edited lines; untracked files count whole. Every file is compared as
 * text (`--text`): otherwise a `-diff` or `binary` attribute in .gitattributes, or a NUL byte,
 * makes git print "Binary files … differ" without lines, and the change would seem to touch none.
 * `pathspecs` keeps binary files with other extensions out of that comparison (an empty list selects
 * every file).
 */
export function changedLines(
  cwd: string,
  commit: string,
  pathspecs: string[],
  readGit: (cwd: string, args: string[]) => string = git,
  { interHunkContext }: { interHunkContext?: number } = {},
): Map<string, [number, number][]> {
  const diff = readGit(cwd, [
    "-c",
    "core.quotePath=false",
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--text",
    "--no-color",
    "--no-prefix",
    "--unified=0",
    ...(interHunkContext === undefined ? [] : [`--inter-hunk-context=${interHunkContext}`]),
    "--find-renames",
    "--relative",
    commit,
    "--",
    ...pathspecs,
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
  const untracked = readGit(cwd, [
    "ls-files",
    "-z",
    "--others",
    "--exclude-standard",
    "--",
    ...pathspecs,
  ]);
  for (const file of untracked.split("\0").filter(Boolean)) {
    changed.set(file, [[1, Number.MAX_SAFE_INTEGER]]);
  }
  return changed;
}
