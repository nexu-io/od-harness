// Ways a change can hide new code from `clones` and `unused` without owner review, found in the
// files and lines it adds or edits (`changedLines`): inline markers the tool honours, JSDoc tags
// knip never reports, and tracked files that ignore rules keep away from the tools.
import { readFileSync } from "node:fs";
import path from "node:path";
import { changedPaths, ignoredTrackedFiles, listFiles } from "./git.ts";

export type ChangedLines = Map<string, [number, number][]>;

/** The extensions of the JavaScript and TypeScript files jscpd and knip analyse here. */
const SCRIPT_EXTENSIONS: string[] = ["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts"];

/** Pathspecs for the script files, minus `ignore` globs (relative to the working directory). */
export function scriptPathspecs(ignore: string[] = []): string[] {
  return [
    ...SCRIPT_EXTENSIONS.map((ext) => `:(glob)**/*.${ext}`),
    ...ignore.map((glob) => `:(exclude,glob)${glob}`),
  ];
}

const touches = (ranges: [number, number][] | undefined, start: number, end: number): boolean =>
  (ranges ?? []).some(([from, to]) => from <= end && to >= start);

function read(cwd: string, file: string): string | null {
  try {
    return readFileSync(path.join(cwd, file), "utf8");
  } catch {
    return null;
  }
}

/**
 * Added or edited lines that match `pattern`, in the files `pathspecs` selects, as
 * "file (count)" per file.
 */
export function addedLinesMatching(
  cwd: string,
  changed: ChangedLines,
  pattern: RegExp,
  pathspecs: string[],
): string[] {
  const found: string[] = [];
  for (const file of listFiles(cwd, pathspecs)) {
    const ranges = changed.get(file);
    if (!ranges || ranges.length === 0) continue;
    const lines = read(cwd, file)?.split("\n") ?? [];
    const hits = lines.filter((text, i) => touches(ranges, i + 1, i + 1) && pattern.test(text));
    if (hits.length > 0) found.push(`${file} (${hits.length})`);
  }
  return found;
}

/**
 * Tracked files that ignore rules exclude, among those `pathspecs` selects, when this change adds
 * or edits them, or edits an ignore file (`ignoreFiles`, by name) anywhere: jscpd and knip skip
 * such files, so a new file there, or an existing one newly ignored, would escape the gate.
 * `.gitignore` stands for git's standard rules; other names are read per directory (jscpd also
 * reads `.ignore`).
 */
export function changedIgnoredFiles(
  cwd: string,
  commit: string,
  changed: ChangedLines,
  pathspecs: string[],
  ignoreFiles: string[] = [".gitignore"],
): string[] {
  const ignored = new Set([
    ...ignoredTrackedFiles(cwd, pathspecs),
    ...ignoreFiles
      .filter((name) => name !== ".gitignore")
      .flatMap((name) => ignoredTrackedFiles(cwd, pathspecs, name)),
  ]);
  if (ignored.size === 0) return [];
  const rulesChanged = changedPaths(cwd, commit).some((file) =>
    ignoreFiles.includes(path.posix.basename(file)),
  );
  return [...ignored].filter((file) => rulesChanged || (changed.get(file) ?? []).length > 0).sort();
}

/** The JSDoc tags with which knip never reports an export (knip's `isAlwaysIgnored`). */
const HIDING_TAG = /@(public|beta|alias)\b/;

export interface TaggedDeclaration {
  /** The tag, with its "@". */
  tag: string;
  /** The JSDoc comment's first line (1-based). */
  start: number;
  /** The last line of the declaration it documents (1-based). */
  end: number;
}

/**
 * JSDoc comments with a tag that hides an export from knip, each with the declaration it
 * documents: the next line that is not blank or a line comment (or the rest of the comment's
 * last line), up to the closing brace of a multi-line `export { … }` list.
 */
export function taggedDeclarations(text: string): TaggedDeclaration[] {
  const lines = text.split("\n");
  const found: TaggedDeclaration[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const open = line.indexOf("/**");
    if (open === -1) continue;
    let close = i;
    let closeAt = line.indexOf("*/", open + 2);
    while (closeAt === -1 && close < lines.length - 1) {
      close++;
      closeAt = (lines[close] ?? "").indexOf("*/");
    }
    if (closeAt === -1) break; // an unclosed comment runs to the end of the file
    const last = lines[close] ?? "";
    const body =
      close === i
        ? line.slice(open, closeAt)
        : [line.slice(open), ...lines.slice(i + 1, close), last.slice(0, closeAt)].join("\n");
    const tag = HIDING_TAG.exec(body);
    if (tag) {
      let declaration = close;
      let first = last.slice(closeAt + 2);
      if (first.trim() === "") {
        declaration = close + 1;
        while (declaration < lines.length && /^\s*(\/\/.*)?$/.test(lines[declaration] ?? "")) {
          declaration++;
        }
        first = lines[declaration] ?? "";
      }
      let end = Math.min(declaration, lines.length - 1);
      if (/^\s*export\s+(type\s+)?\{/.test(first) && !first.includes("}")) {
        while (end < lines.length - 1 && !(lines[end] ?? "").includes("}")) end++;
      }
      found.push({ tag: tag[0], start: i + 1, end: end + 1 });
    }
    i = close;
  }
  return found;
}

/**
 * Exports this change adds or edits under a JSDoc tag that hides them from knip, or tags it
 * adds or edits, as "file:line (@tag)".
 */
export function hidingTags(cwd: string, changed: ChangedLines): string[] {
  const found: string[] = [];
  for (const [file, ranges] of changed) {
    if (ranges.length === 0 || !SCRIPT_EXTENSIONS.some((ext) => file.endsWith(`.${ext}`))) {
      continue;
    }
    const text = read(cwd, file);
    if (text === null) continue;
    for (const { tag, start, end } of taggedDeclarations(text)) {
      if (touches(ranges, start, end)) found.push(`${file}:${start} (${tag})`);
    }
  }
  return found;
}
