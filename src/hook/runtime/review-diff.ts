import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import path from "node:path";
import { headerPath } from "../../cli/git.ts";
import type { HookIO } from "./io.ts";

export interface ReviewPatch {
  path: string;
  view: "worktree" | "index";
  diff: string;
}

const MAX_PATCH_BYTES = 16 * 1024;
const source = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt)$/i;
const gateConfig =
  /(?:^|\/)(?:\.oxlintrc\.json|\.harness\/config\.json|(?:vitest|jest|eslint)\.config\.\w+|codecov\.ya?ml|package\.json)$/i;
const testPath = /(?:^|\/)(?:__tests__|tests?|specs?)\/|(?:^|[./_])(?:test|spec)[._]/i;
const riskLine =
  /\b(?:catch|throw|throws|except|raise|expect|assert\w*|\w*threshold\w*|coverage\w*|max[_-]?(?:warnings|errors|lines)|min[_-]?coverage)\b|(?:eslint|oxlint)-disable|@ts-(?:ignore|expect-error)|fail-open:/i;

export function eligibleReviewFile(file: string): boolean {
  return source.test(file) || gateConfig.test(file);
}

function riskyPatch(file: string, diff: string): boolean {
  const gate = gateConfig.test(file);
  return diff.split(/^@@ .*? @@.*$/m).some((hunk) => {
    const handler = /\bcatch\b|@throws\b/.test(hunk);
    return hunk
      .split("\n")
      .some(
        (line) =>
          /^[+-]/.test(line) &&
          (testPath.test(file) ||
            riskLine.test(line) ||
            (handler && /\breturn\b|\b(?:console|logger)\.(?:error|warn)\b/.test(line)) ||
            (gate && /\b(?:branches|functions|lines|statements)\b.*\d/i.test(line))),
      );
  });
}

function newFileDiff(file: string): string {
  const stat = lstatSync(file);
  if (!stat.isFile()) return "";
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) return "";
    const buffer = Buffer.alloc(MAX_PATCH_BYTES + 1);
    let count = 0;
    while (count < buffer.length) {
      const n = readSync(fd, buffer, count, buffer.length - count, null);
      if (!n) break;
      count += n;
    }
    if (buffer.subarray(0, count).includes(0)) return "";
    if (count > MAX_PATCH_BYTES)
      throw new Error("New source file exceeds the review input budget.");
    const lines = buffer.toString("utf8", 0, count).split("\n");
    if (lines.at(-1) === "") lines.pop();
    return [`@@ -0,0 +1,${lines.length} @@`, ...lines.map((line) => `+${line}`)].join("\n");
  } finally {
    closeSync(fd);
  }
}

export function reviewPatches(
  io: HookIO,
  root: string,
  base: string,
  paths?: readonly string[],
): ReviewPatch[] {
  if (paths?.length === 0) return [];
  const touched = paths && new Set(paths);
  const selected = (file: string) => eligibleReviewFile(file) && (!touched || touched.has(file));
  const patches: ReviewPatch[] = [];
  let bytes = 0;
  const add = (file: string, view: ReviewPatch["view"], diff: string) => {
    if (!riskyPatch(file, diff)) return;
    bytes += Buffer.byteLength(file) + Buffer.byteLength(diff);
    if (bytes > MAX_PATCH_BYTES) throw new Error("Risky changes exceed the review input budget.");
    patches.push({ path: file, view, diff });
  };
  const git = (args: readonly string[]) => io.git(root, ["--literal-pathspecs", ...args]) ?? "";
  const pathspecs = paths && Buffer.byteLength(paths.join("\0")) < 8192 ? paths : [];
  const working = new Map<string, string>();
  for (const view of ["worktree", "index"] as const) {
    const diff = git([
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--no-renames",
      "--no-prefix",
      "-U12",
      ...(view === "index" ? ["--cached"] : []),
      base,
      "--",
      ...pathspecs,
    ]);
    for (const section of diff.split(/^diff --git /m)) {
      const header = /^--- (.+)\n\+\+\+ (.+)\n(?=@@ )/m.exec(section);
      if (!header) continue;
      const file = headerPath(header[2] === "/dev/null" ? header[1]! : header[2]!);
      if (!selected(file)) continue;
      const hunks = section.slice(header.index + header[0].length);
      if (view === "index" && working.get(file) === hunks) continue;
      add(file, view, hunks);
      if (view === "worktree") working.set(file, hunks);
    }
  }
  for (const file of git(["ls-files", "--others", "--exclude-standard", "-z", "--", ...pathspecs])
    .split("\0")
    .filter(selected)) {
    io.remaining();
    add(file, "worktree", newFileDiff(path.join(root, file)));
  }
  return patches;
}
