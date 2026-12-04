// Ways a change can hide new code from `clones` and `unused` without owner review, found in the
// files and lines it adds or edits (`changedLines`): inline markers the tool honours, JSDoc tags
// knip never reports, and tracked files that ignore rules keep away from the tools. Markers and
// tags count only in comments, as the parser knip uses reads them (`scriptComments`).
import { readFileSync } from "node:fs";
import path from "node:path";
import { type Comment, parseSync } from "oxc-parser";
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
 * The comments of a JavaScript or TypeScript file as oxc-parser reads them, the parser and version
 * knip reads JSDoc tags with (`sourceType: "unambiguous"` and the language from the file name, as
 * knip parses): text in a string, a template literal, a regular expression or JSX text is not a
 * comment. `clean` is false when the parser reports a syntax error; comments after the error may
 * then be missing.
 */
function scriptComments(file: string, text: string): { comments: Comment[]; clean: boolean } {
  const { comments, errors } = parseSync(file, text, { sourceType: "unambiguous" });
  return { comments, clean: errors.length === 0 };
}

/** The offset at which each line of `text` starts (lines split at "\n", 0-based). */
function lineStarts(text: string): number[] {
  const starts = [0];
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) starts.push(at + 1);
  return starts;
}

/** The 0-based line that holds `offset`, given the `starts` of the lines. */
function lineAt(starts: number[], offset: number): number {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if ((starts[mid] ?? 0) <= offset) low = mid;
    else high = mid - 1;
  }
  return low;
}

/**
 * The lines (1-based) of `file` on which a comment holds `marker`. A file the parser cannot read
 * without a syntax error is scanned line by line with `fallback` instead, which may also match text
 * in strings: such a file is checked no less than before.
 */
function commentLinesWith(file: string, text: string, marker: string, fallback: RegExp): number[] {
  const { comments, clean } = scriptComments(file, text);
  if (!clean) {
    return text.split("\n").flatMap((line, i) => (fallback.test(line) ? [i + 1] : []));
  }
  const starts = lineStarts(text);
  const lines = new Set<number>();
  for (const { start, end } of comments) {
    const body = text.slice(start, end);
    for (let at = body.indexOf(marker); at !== -1; at = body.indexOf(marker, at + 1)) {
      lines.add(lineAt(starts, start + at) + 1);
    }
  }
  return [...lines].sort((a, b) => a - b);
}

/**
 * Added or edited lines on which a comment holds `marker` (`commentLinesWith`), in the files
 * `pathspecs` selects, as "file (count)" per file.
 */
export function addedCommentsWith(
  cwd: string,
  changed: ChangedLines,
  marker: string,
  fallback: RegExp,
  pathspecs: string[],
): string[] {
  const found: string[] = [];
  for (const file of listFiles(cwd, pathspecs)) {
    const ranges = changed.get(file);
    if (!ranges || ranges.length === 0) continue;
    const text = read(cwd, file);
    if (text === null) continue;
    const hits = commentLinesWith(file, text, marker, fallback).filter((line) =>
      touches(ranges, line, line),
    );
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
 * last line), up to the closing brace of a multi-line `export { … }` list. Only comments count
 * (`scriptComments`, with `file` naming the language), whatever the parser reports: knip reads the
 * tags from the same comments.
 */
export function taggedDeclarations(text: string, file = "source.ts"): TaggedDeclaration[] {
  const lines = text.split("\n");
  const starts = lineStarts(text);
  const found: TaggedDeclaration[] = [];
  for (const comment of scriptComments(file, text).comments) {
    if (comment.type !== "Block" || !text.startsWith("/**", comment.start)) continue;
    const i = lineAt(starts, comment.start);
    // The closing "*/": its line, and its column in that line.
    const close = lineAt(starts, comment.end - 2);
    const closeAt = comment.end - 2 - (starts[close] ?? 0);
    const last = lines[close] ?? "";
    const body = text.slice(comment.start, comment.end - 2);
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
    for (const { tag, start, end } of taggedDeclarations(text, file)) {
      if (touches(ranges, start, end)) found.push(`${file}:${start} (${tag})`);
    }
  }
  return found;
}
