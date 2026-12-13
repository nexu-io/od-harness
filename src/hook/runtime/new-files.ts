import { lstatSync, readlinkSync } from "node:fs";
import path from "node:path";
import { readOptional, type HookIO } from "./io.ts";

// Let Git apply pathspec magic, exclusions, nested .gitignore files and the caller's -C.
export function scanNewFiles(
  io: HookIO,
  cwd: string,
  paths: readonly string[],
  force: boolean,
  literal: boolean,
  update: boolean,
  inspect: (file: string, content: string) => boolean,
): boolean {
  let complete = false;
  try {
    let directory = cwd;
    const git = (args: string[]) =>
      io.git(directory, [...(literal ? ["--literal-pathspecs"] : []), ...args], [], {
        timeout: io.remaining(),
        env: { GIT_NO_LAZY_FETCH: "1" },
      });
    const root = git(["rev-parse", "--show-toplevel"])?.trimEnd();
    if (!root) return false;
    if (!paths.length) directory = root; // git add -A in a subdirectory covers the whole tree.
    const untracked = update
      ? ""
      : git([
          "ls-files",
          "--others",
          "-z",
          "--full-name",
          ...(force ? [] : ["--exclude-standard"]),
          "--",
          ...paths,
        ]);
    const staged = git([
      "diff",
      "--cached",
      "--ita-visible-in-index",
      "--name-only",
      "--no-relative",
      "--no-renames",
      "--no-ext-diff",
      "--diff-filter=A",
      "-z",
      "--",
      ...paths,
    ]);
    if (untracked === null || staged === null) return false;
    const names = new Set((untracked + staged).split("\0"));
    let remaining = 16 * 1024 * 1024;
    for (const name of names) {
      if (!name) continue;
      if (name.includes("\ufffd")) return false;
      io.remaining();
      const file = path.join(root, name);
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (!stat || stat.isDirectory()) continue;
      remaining -= stat.size;
      if (remaining < 0) return false;
      const text = stat.isSymbolicLink() ? readlinkSync(file) : readOptional(file);
      if (text === undefined || !inspect(file, text)) return false;
    }
    complete = true;
  } catch {
    // Never include file contents or diagnostics in the refusal.
    complete = false;
  }
  return complete;
}
