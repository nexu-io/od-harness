import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { type Comment, parseSync, Visitor } from "oxc-parser";
import { readCommentsIgnore } from "./config.ts";
import type { DiagnosticReport } from "./diagnostic.ts";
import { type Format, print, printReport } from "./gate-output.ts";
import { changedLines, repositoryPrefix, resolveRef } from "./git.ts";
import { scriptPathspecs } from "./hiding.ts";
import { reportDiagnostic } from "./report.ts";

const EXTENSIONS = ["ts", "tsx", "js", "jsx", "mjs", "cjs", "css"];
const TEST_PATHS = [
  "**/*.test.*",
  "**/*.spec.*",
  ...["__tests__", "__mocks__", "__fixtures__", "fixtures", "test", "tests", "e2e"].map(
    (dir) => "**/" + dir + "/**",
  ),
];
const TOOL_MARKERS = [
  /^(?:eslint-|oxlint-|eslint [\w/@-]+\s*:|globals? [\w$]+(?:\s*[:,]|\s*$))/,
  /^(?:@ts-(?:expect-error|ignore|nocheck|check|self-types)|\/ ?<reference|@flow\b)/,
  /^(?:prettier-ignore|biome-ignore|oxfmt-ignore|dprint-ignore|@format\b)/,
  /^(?:(?:istanbul|c8|v8) ignore|@(?:vitest|jest)-environment)/,
  /^(?:[#@]__(?:PURE|NO_SIDE_EFFECTS)__|@vite-ignore|webpack[A-Z]|@jsx|@refresh)/,
  /^(?:@license|@preserve|sourceMappingURL|@internal$)/,
  /^#?(?:end)?region\b/,
  /^(?:fail-open:|knip-ignore|fallow-ignore|jscpd:|harness-|cspell:)/,
  /^(?:html|css|sql|gql|graphql|glsl|svg)$/,
];
const FIX =
  "list them with od-harness comments --base origin/main --format json, delete those that restate the code, narrate steps, label sections or describe the change, and keep one-line whys.";
const DOCS = "https://github.com/nexu-io/od-harness/blob/main/docs/comments.md";

function cssComments(source: string): Comment[] {
  const tokens =
    /(?<![\w-])url\(\s*(?![\s'"])(?:\\[\s\S]|[^\\)])*\)|"(?:\\[\s\S]|[^"\\\r\n\f])*"?|'(?:\\[\s\S]|[^'\\\r\n\f])*'?|\\[\s\S]|\/\*[\s\S]*?(?:\*\/|$)/gi;
  const comments: Comment[] = [];
  for (const match of source.matchAll(tokens)) {
    const token = match[0];
    if (!token.startsWith("/*")) continue;
    comments.push({
      type: "Block",
      value: token.slice(2, token.endsWith("*/") ? -2 : undefined),
      start: match.index,
      end: match.index + token.length,
    });
  }
  return comments;
}

function isBudgetComment({ type, value }: Comment): boolean {
  if (
    type === "Block" &&
    (/^(?:\*(?!\*)|!)/.test(value) || /\b(?:copyright|license)\b/i.test(value))
  ) {
    return false;
  }
  const body = value.trim();
  return !TOOL_MARKERS.some((pattern) => pattern.test(body));
}

function commentSpans(file: string, source: string) {
  const css = file.endsWith(".css");
  const script = css
    ? null
    : parseSync(file, source, {
        sourceType: "unambiguous",
        ...(file.endsWith(".ts") || file.endsWith(".tsx") ? {} : { lang: "jsx" }),
      });
  if (script?.errors.length && script.program.body.length === 0) return null;
  const spans = (script?.comments ?? cssComments(source)).map((comment) => {
    const { start, end } = comment;
    return { start, end, counts: isBudgetComment(comment) };
  });
  if (script && spans.length && source.includes("</")) {
    new Visitor({
      JSXExpressionContainer({ expression, start, end }) {
        if (expression.type !== "JSXEmptyExpression") return;
        if (!source.slice(start + 1, end - 1).includes("/*")) return;
        spans.push(
          { start, end: start + 1, counts: false },
          { start: end - 1, end, counts: false },
        );
      },
    }).visit(script.program);
    return spans.toSorted((a, b) => a.start - b.start);
  }
  return spans;
}

function countAddedLines(file: string, source: string, ranges: [number, number][]) {
  const spans = commentSpans(file, source);
  const commentLines: number[] = [];
  let codeLines = 0;
  if (!spans) return { codeLines, commentLines };
  let offset = 0;
  let rangeIndex = 0;
  let commentIndex = 0;
  for (const [index, text] of source.split("\n").entries()) {
    const line = index + 1;
    const start = offset;
    const end = start + text.length;
    offset = end + 1;
    while (line > (ranges[rangeIndex]?.[1] ?? Infinity)) rangeIndex++;
    const range = ranges[rangeIndex];
    if (range === undefined) break;
    if (line < range[0] || text.trim() === "") continue;

    while ((spans[commentIndex]?.end ?? Infinity) <= start) commentIndex++;
    let outside = "";
    let cursor = start;
    let counts = false;
    for (let i = commentIndex; i < spans.length; i++) {
      const span = spans[i];
      if (!span || span.start >= end) break;
      outside += source.slice(cursor, span.start);
      cursor = Math.min(span.end, end);
      counts ||= span.counts;
    }
    outside = (outside + source.slice(cursor, end)).trim();
    if (outside !== "") codeLines++;
    else if (counts) commentLines.push(line);
  }
  return { codeLines, commentLines };
}

function budgetNotice(comments: number, code: number): DiagnosticReport["diagnostics"] {
  if (comments <= 20 || code === 0 || comments * 20 <= code) return [];
  const ratio = (100 * comments) / code;
  const integral = Math.round(ratio);
  const rounded = integral === 5 ? Number(ratio.toFixed(2)) : integral;
  const percent = rounded === 5 ? ">5" : rounded;
  return [
    {
      file: "",
      line: 1,
      kind: "comment-budget",
      severity: "notice",
      message: `This change adds ${comments} comment lines for ${code} lines of code (${percent}%).`,
      fix: FIX,
      exemption: "No exemption.",
      docs: DOCS,
      isNew: true,
    },
  ];
}

export function runComments(cwd: string, ref: string, format: Format): number {
  const commit = resolveRef(cwd, ref);
  const pathspecs = scriptPathspecs(EXTENSIONS, [...TEST_PATHS, ...readCommentsIgnore(cwd)]);
  const changed = changedLines(cwd, commit, pathspecs, undefined, { interHunkContext: 0 });
  const prefix = repositoryPrefix(cwd);
  const commentLines: { file: string; line: number }[] = [];
  let addedCodeLines = 0;
  for (const file of [...changed.keys()].toSorted()) {
    const ranges = changed.get(file);
    if (!ranges?.length) continue;
    const absolute = path.join(cwd, file);
    if (!lstatSync(absolute, { throwIfNoEntry: false })?.isFile()) continue;
    const counted = countAddedLines(file, readFileSync(absolute, "utf8"), ranges);
    addedCodeLines += counted.codeLines;
    const repoFile = path.posix.join(prefix, file);
    for (const line of counted.commentLines) commentLines.push({ file: repoFile, line });
  }

  const addedCommentLines = commentLines.length;
  const diagnostics = budgetNotice(addedCommentLines, addedCodeLines);
  const summary = `${addedCommentLines} added comment lines, ${addedCodeLines} added code lines`;
  if (format === "json") {
    const report = {
      ok: true,
      diagnostics,
      summary,
      addedCodeLines,
      addedCommentLines,
      commentLines,
    };
    printReport(report);
    return 0;
  }
  for (const diagnostic of diagnostics) reportDiagnostic(diagnostic, { format });
  return print("comments", { ok: true, errors: [], notes: [] }, summary);
}
