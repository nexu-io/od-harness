import { execFileSync, spawnSync } from "node:child_process";

export class UsageError extends Error {
  override name = "UsageError";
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
