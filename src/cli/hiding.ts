// Ways a change can hide new code from `clones` and `unused` without owner review, found in the
// files and lines it adds or edits (`changedLines`): inline markers the tool honours, tags in
// comments with which knip never reports an export, and tracked files that ignore rules keep away
// from the tools. Markers count anywhere in a line's text, as jscpd reads them; tags only in
// comments, as the parser knip uses reads them (`scriptComments`).
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import path from "node:path";
import { type Comment, parseSync } from "oxc-parser";
import { errorCode } from "./fs-errors.ts";
import { changedPaths, ignoredTrackedFiles, listFiles } from "./git.ts";

export type ChangedLines = Map<string, [number, number][]>;

/** The extensions of the JavaScript and TypeScript files knip analyses (its DEFAULT_EXTENSIONS). */
export const SCRIPT_EXTENSIONS: string[] = ["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts"];

/**
 * The extensions of the files jscpd 5.4.3 scans with the formats of `JSCPD_SETTINGS` (javascript,
 * typescript, jsx, tsx): knip's, plus `.es` and `.es6`, which jscpd reads as JavaScript. Review it
 * when upgrading jscpd; test/cli/clones.test.ts runs jscpd on candidate extensions to check it.
 */
export const JSCPD_EXTENSIONS: string[] = [...SCRIPT_EXTENSIONS, "es", "es6"];

/**
 * First lines for which jscpd 5.4.3 scans a file without an extension in `JSCPD_EXTENSIONS` as
 * JavaScript: a shebang that contains `node` anywhere, case-sensitively (`env node`,
 * `/usr/bin/node16`, `env nodemon`, `/usr/bin/xnode`, `env sh -c node`, …), however long the line.
 * jscpd ends the line at `\n` only, so `[^\n]` and not `.` (which stops at `\r` and U+2028). jscpd
 * skips such a line that also names python; matching it anyway only fails closed. Review it when
 * upgrading jscpd; test/cli/clones.test.ts runs jscpd on candidate first lines to check it.
 */
const NODE_SHEBANG = /^#![^\n]*node/;

/**
 * Whether `file` (relative to `cwd`) is a regular file or a symbolic link to one. statSync returns
 * undefined when it is missing or a parent is not a directory; a symbolic link in a loop (ELOOP)
 * leads to no file either.
 */
function isFile(cwd: string, file: string): boolean {
  try {
    return statSync(path.join(cwd, file), { throwIfNoEntry: false })?.isFile() ?? false;
  } catch (error) {
    if (errorCode(error) === "ELOOP") return false;
    throw error;
  }
}

/**
 * The first line of `file` up to `\n`, however long, when it starts with `#!`; otherwise "". Also
 * "" when `file` is not a regular file (deleted in the working tree, a submodule): jscpd cannot
 * scan it either. Other read errors fail the command.
 */
function readFirstLine(cwd: string, file: string): string {
  if (!isFile(cwd, file)) return "";
  let fd: number | undefined;
  try {
    fd = openSync(path.join(cwd, file), "r");
    const chunks: Buffer[] = [];
    for (let position = 0; ;) {
      const chunk = Buffer.alloc(4096);
      const bytes = readSync(fd, chunk, 0, chunk.length, position);
      const data = chunk.subarray(0, bytes);
      if (position === 0 && (data[0] !== 0x23 || data[1] !== 0x21)) return "";
      const end = data.indexOf(0x0a);
      chunks.push(end === -1 ? data : data.subarray(0, end));
      if (end !== -1 || bytes === 0) break;
      position += bytes;
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Subset of `files` (relative to `cwd`) that do not have an extension in `JSCPD_EXTENSIONS` and
 * whose first line matches `NODE_SHEBANG`. Only the first line of each file is read, and only the
 * first 4 KiB of a file that does not start with `#!`. Over-matching a file whose extension jscpd
 * maps to another format (such as `.sh` or `.txt`) is deliberate: it can only fail closed on marker
 * text or an ignore rule in that file.
 */
export function nodeShebangFiles(cwd: string, files: Iterable<string>): string[] {
  const found: string[] = [];
  for (const file of new Set(files)) {
    if (JSCPD_EXTENSIONS.some((ext) => file.endsWith(`.${ext}`))) continue;
    if (NODE_SHEBANG.test(readFirstLine(cwd, file))) found.push(file);
  }
  return found;
}

/**
 * Pathspecs for the files with these `extensions`, plus any `extra` literal files, minus `ignore`
 * globs (relative to the working directory).
 */
export function scriptPathspecs(
  extensions: string[],
  ignore: string[] = [],
  extra: string[] = [],
): string[] {
  return [
    ...extensions.map((ext) => `:(glob)**/*.${ext}`),
    ...extra.map((file) => `:(literal)${file}`),
    ...ignore.map((glob) => `:(exclude,glob)${glob}`),
  ];
}

const touches = (ranges: [number, number][] | undefined, start: number, end: number): boolean =>
  (ranges ?? []).some(([from, to]) => from <= end && to >= start);

/**
 * The text of `file`, or null when it is not a regular file (deleted in the working tree, a
 * submodule): there is nothing in it to scan. Other read errors fail the command.
 */
function read(cwd: string, file: string): string | null {
  return isFile(cwd, file) ? readFileSync(path.join(cwd, file), "utf8") : null;
}

/**
 * Added or edited lines that match `pattern`, in the files `pathspecs` selects, as
 * "file (count)" per file. The whole text of a line counts: a comment, a string or code.
 */
export function addedLinesMatching(
  cwd: string,
  changed: ChangedLines,
  pattern: RegExp,
  pathspecs: string[],
): { file: string; line: number; count: number }[] {
  const found: { file: string; line: number; count: number }[] = [];
  for (const file of listFiles(cwd, pathspecs)) {
    const ranges = changed.get(file);
    if (!ranges || ranges.length === 0) continue;
    const lines = read(cwd, file)?.split("\n") ?? [];
    const hits: number[] = [];
    for (const [i, text] of lines.entries()) {
      if (touches(ranges, i + 1, i + 1) && pattern.test(text)) hits.push(i + 1);
    }
    const [line] = hits;
    if (line !== undefined) found.push({ file, line, count: hits.length });
  }
  return found;
}

/**
 * The comments of a JavaScript or TypeScript file as oxc-parser reads them, the parser and version
 * knip reads tags with (`sourceType: "unambiguous"` and the language from the file name, as
 * knip parses): text in a string, a template literal, a regular expression or JSX text is not a
 * comment. Like knip, this takes the comments the parser reports even after a syntax error.
 */
function scriptComments(file: string, text: string): Comment[] {
  return parseSync(file, text, { sourceType: "unambiguous" }).comments;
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
  return [...ignored]
    .filter((file) => rulesChanged || (changed.get(file) ?? []).length > 0)
    .toSorted();
}

/** The tags with which knip never reports an export (knip's `isAlwaysIgnored`). */
const HIDING_TAG = /@(public|beta|alias)\b/;

/** A space, a tab, "\n" or "\r": what knip skips after a comment. */
const isBlank = (code: number): boolean => code === 32 || code === 9 || code === 10 || code === 13;

/**
 * Whether knip reads tags from `comment` (knip's `buildJSDocTagLookup`): every block comment,
 * `/* … *\/` as well as `/** … *\/`, and a line comment with only spaces and tabs before it on its
 * line. A line comment after code on its line is not read.
 */
function readsTags(text: string, comment: Comment): boolean {
  if (comment.type === "Block") return true;
  let at = comment.start;
  while (at > 0 && (text.charCodeAt(at - 1) === 32 || text.charCodeAt(at - 1) === 9)) at--;
  return at === 0 || text.charCodeAt(at - 1) === 10 || text.charCodeAt(at - 1) === 13;
}

/**
 * For each comment, the offset of the code it documents, as knip finds it: the first character
 * after the comment that is not blank (`isBlank`). Comments with only blanks between them form a
 * group, and every comment of the group documents the code after the group's last comment.
 */
function documentedOffsets(text: string, comments: Comment[]): number[] {
  const offsets: number[] = [];
  let reach = text.length;
  for (let i = comments.length - 1; i >= 0; i--) {
    let at = comments[i]?.end ?? text.length;
    while (at < text.length && isBlank(text.charCodeAt(at))) at++;
    if (at !== comments[i + 1]?.start) reach = at;
    offsets[i] = reach;
  }
  return offsets;
}

export interface TaggedDeclaration {
  /** The tag, with its "@". */
  tag: string;
  /** The first line of the comment that holds the tag (1-based). */
  start: number;
  /** The last line of the declaration it documents (1-based). */
  end: number;
}

/** The offset of the first "}" at or after `from` that is not in one of the `comments`. */
function closingBrace(text: string, comments: Comment[], from: number): number {
  for (let at = text.indexOf("}", from); at !== -1; at = text.indexOf("}", at + 1)) {
    if (!comments.some((comment) => comment.start <= at && at < comment.end)) return at;
  }
  return -1;
}

/**
 * Comments with a tag that hides an export from knip, each with the declaration it documents:
 * the line of the first character after the comment's group (`documentedOffsets`), up to the
 * closing brace of an `export { … }` list (a brace in a comment inside the list does not close
 * it). Comments count as knip reads them (`scriptComments`, with `file` naming the language;
 * `readsTags`), whatever the parser reports.
 */
export function taggedDeclarations(text: string, file = "source.ts"): TaggedDeclaration[] {
  const starts = lineStarts(text);
  const comments = scriptComments(file, text);
  const documented = documentedOffsets(text, comments);
  const found: TaggedDeclaration[] = [];
  comments.forEach((comment, i) => {
    const tag = readsTags(text, comment) ? HIDING_TAG.exec(comment.value) : null;
    if (!tag) return;
    const at = documented[i] ?? text.length;
    let end = at;
    if (/^\s*export\s+(type\s+)?\{/.test(text.slice(at))) {
      const close = closingBrace(text, comments, at);
      end = close === -1 ? text.length : close;
    }
    found.push({
      tag: tag[0],
      start: lineAt(starts, comment.start) + 1,
      end: lineAt(starts, end) + 1,
    });
  });
  return found;
}

/**
 * Exports this change adds or edits under a tag that hides them from knip, or tags it adds or
 * edits.
 */
export function hidingTags(
  cwd: string,
  changed: ChangedLines,
): { file: string; line: number; tag: string }[] {
  const found: { file: string; line: number; tag: string }[] = [];
  for (const [file, ranges] of changed) {
    if (ranges.length === 0 || !SCRIPT_EXTENSIONS.some((ext) => file.endsWith(`.${ext}`))) {
      continue;
    }
    const text = read(cwd, file);
    if (text === null) continue;
    for (const { tag, start, end } of taggedDeclarations(text, file)) {
      if (touches(ranges, start, end)) found.push({ file, line: start, tag });
    }
  }
  return found;
}
