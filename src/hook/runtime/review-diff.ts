import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import path from "node:path";
import { headerPath } from "../../cli/git.ts";
import type { HookIO } from "./io.ts";

export interface ReviewPatch {
  path: string;
  view: "worktree" | "index";
  diff: string;
}

export const hunkHeader: RegExp = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

const MAX_PATCH_BYTES = 16 * 1024;
const source = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt)$/i;
const gateConfig =
  /(?:^|\/)(?:\.harness\/config\.json|(?:vitest|jest|eslint)\.config\.\w+|codecov\.ya?ml|package\.json)$/i;
const dedicatedGate =
  /(?:^|\/)(?:tsconfig[^/]*\.json|knip\.jsonc?|\.oxlintrc\.jsonc?|(?:oxlint|knip)\.config\.\w+)$/i;
const testPath = /(?:^|\/)(?:__tests__|tests?|specs?|e2e)\/|(?:^|[./_])(?:tests?|specs?)[._]/i;
const jvmTest = /(?:Test|Spec)\.(?:java|kt)$/;
const riskLine =
  /\b(?:catch|throw|throws|except|raise|expect|assert\w*|\w*threshold\w*|coverage\w*|max[_-]?(?:warnings|errors|lines)|min[_-]?coverage)\b|(?:eslint|oxlint)-disable|@ts-(?:ignore|expect-error)|fail-open:/i;

export function eligibleReviewFile(file: string): boolean {
  return source.test(file) || gateConfig.test(file) || dedicatedGate.test(file);
}

// Git prefixes every content record. Only LF can introduce another header.
function* sections(lines: string[], starts: (line: string) => boolean): Generator<string[]> {
  let start = -1;
  for (const [index, line] of lines.entries()) {
    if (!starts(line)) continue;
    if (start >= 0) yield lines.slice(start, index);
    start = index;
  }
  if (start >= 0) yield lines.slice(start);
}

/** `.then(onFulfilled, onRejected)`: a comma at the call's top level, scanned linearly. */
export function thenWithRejectionHandler(line: string): boolean {
  const open = /\.then\s*\(/g;
  for (let match = open.exec(line); match; match = open.exec(line)) {
    let depth = 1;
    const end = Math.min(line.length, open.lastIndex + 400);
    for (let i = open.lastIndex; i < end && depth > 0; i++) {
      const char = line[i];
      if (char === "(" || char === "[" || char === "{") depth++;
      else if (char === ")" || char === "]" || char === "}") depth--;
      else if (char === "," && depth === 1) return true;
    }
  }
  return false;
}

function riskyPatch(file: string, diff: string): boolean {
  const gate = gateConfig.test(file);
  const reviewAllEdits = testPath.test(file) || jvmTest.test(file) || dedicatedGate.test(file);
  for (const hunk of sections(diff.split("\n"), (line) => hunkHeader.test(line))) {
    const catchContext = hunk.some((line) => /\bcatch\b/.test(line));
    const throwsContract = hunk.some((line) => /@throws\b/.test(line));
    if (
      hunk.some(
        (line) =>
          /^[+-]/.test(line) &&
          (reviewAllEdits ||
            catchContext ||
            riskLine.test(line) ||
            thenWithRejectionHandler(line) ||
            (throwsContract && /\breturn\b|\b(?:console|logger)\.(?:error|warn)\b/.test(line)) ||
            (gate && /\b(?:branches|functions|lines|statements)\b.*\d/i.test(line))),
      )
    )
      return true;
  }
  return false;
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
    const lines = diff.split("\n");
    if (lines.at(-1) === "") lines.pop();
    for (const section of sections(lines, (line) => line.startsWith("diff --git "))) {
      const first = section.findIndex((line) => hunkHeader.test(line));
      if (first < 3) continue;
      const oldPath = section[first - 2]!;
      const newPath = section[first - 1]!;
      if (!oldPath.startsWith("--- ") || !newPath.startsWith("+++ ")) continue;
      const file = headerPath((newPath === "+++ /dev/null" ? oldPath : newPath).slice(4));
      if (!selected(file)) continue;
      const hunks = section.slice(first).join("\n");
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
