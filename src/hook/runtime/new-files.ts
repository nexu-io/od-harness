import { lstatSync, readlinkSync } from "node:fs";
import path from "node:path";
import { readOptional, type HookIO } from "./io.ts";

// Each query is a separate -z stream. A truncated last name must never
// combine with the first name from the next query.
function collectNames(output: string | null, names: Set<string>): boolean {
  if (output === null) return false;
  let start = 0;
  while (start < output.length) {
    const end = output.indexOf("\0", start);
    if (end <= start) return false;
    const name = output.slice(start, end);
    if (
      name.includes("\ufffd") ||
      path.isAbsolute(name) ||
      name.split("/").includes("..") ||
      (path.sep === "\\" && name.includes("\\"))
    )
      return false;
    names.add(name);
    start = end + 1;
  }
  return true;
}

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
        env: { GIT_NO_LAZY_FETCH: "1" },
      });
    // A complete answer ends with one newline and names an existing directory;
    // a truncated one could point anywhere and hide every listed file.
    const top = git(["rev-parse", "--show-toplevel"]);
    if (!top?.endsWith("\n")) return false;
    const root = top.slice(0, -1);
    if (!root || root.includes("\n") || !lstatSync(root, { throwIfNoEntry: false })?.isDirectory())
      return false;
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
    const names = new Set<string>();
    if (!collectNames(untracked, names)) return false;
    const listedUntracked = new Set(names);
    if (!collectNames(staged, names)) return false;
    let remaining = 16 * 1024 * 1024;
    for (const name of names) {
      io.remaining();
      const file = path.join(root, name);
      const stat = lstatSync(file, { throwIfNoEntry: false });
      // Git just found this untracked file, so a missing one was not inspected. A
      // staged new file deleted since is dropped from the index by this git add.
      if (!stat && listedUntracked.has(name)) return false;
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
