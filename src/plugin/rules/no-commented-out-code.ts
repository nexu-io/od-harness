import { type Expression, type Program, type Statement, parseSync } from "oxc-parser";
import { docsUrl, message } from "../meta.ts";
import type { Comment, RuleModule } from "../types.ts";

const RULE = "no-commented-out-code";
const TOOL_MARKERS = [
  /^(?:eslint-|oxlint-|eslint [\w/@-]+\s*:|globals? [\w$]+(?:\s*[:,]|\s*$))/,
  /^(?:@ts-(?:expect-error|ignore|nocheck|check|self-types)|\/ ?<reference|@flow\b)/,
  /^(?:prettier-ignore|biome-ignore|oxfmt-ignore|dprint-ignore|@format\b)/,
  /^(?:(?:istanbul|c8|v8) ignore|@(?:vitest|jest)-environment)/,
  /^(?:[#@]__(?:PURE|NO_SIDE_EFFECTS)__|@vite-ignore|webpack[A-Z]|@jsx|@refresh)/,
  /^(?:@license|@preserve|sourceMappingURL|@internal\b$)/,
  /^(?:#(?:end)?region\b|(?:end)?region$)/,
  /^(?:fail-open|knip-ignore|fallow-ignore|jscpd:|harness-|cspell:)/,
  /^(?:html|css|sql|gql|graphql|glsl|svg)$/,
];
const CODE_PUNCTUATION = /[;(){}=<>[\]]/;
const JSX_CODE = /<[A-Z][\w.]*|=\{|>\s*\{/;
const STRONG_STATEMENTS = new Set<Statement["type"]>([
  "VariableDeclaration",
  "FunctionDeclaration",
  "ClassDeclaration",
  "ImportDeclaration",
  "ExportNamedDeclaration",
  "ExportDefaultDeclaration",
  "ExportAllDeclaration",
  "IfStatement",
  "ForStatement",
  "ForOfStatement",
  "ForInStatement",
  "WhileStatement",
  "DoWhileStatement",
  "TryStatement",
  "SwitchStatement",
  "TSInterfaceDeclaration",
  "TSTypeAliasDeclaration",
  "TSEnumDeclaration",
]);

function isToolMarker(value: string): boolean {
  const text = value.trim();
  return TOOL_MARKERS.some((pattern) => pattern.test(text));
}

function ownCommentLines(comments: readonly Comment[], lines: readonly string[]): Set<number> {
  const boundaries = new Map<number, { end: number; outside: string }>();
  const own = new Set<number>();

  function cover(line: number, from: number, to: number): void {
    const previous = boundaries.get(line);
    const gap = lines[line - 1]?.slice(previous?.end ?? 0, from) ?? "";
    boundaries.set(line, { end: to, outside: (previous?.outside ?? "") + gap });
  }

  for (const { loc } of comments) {
    const { start, end } = loc;
    if (start.line === end.line) {
      cover(start.line, start.column, end.column);
    } else {
      cover(start.line, start.column, lines[start.line - 1]?.length ?? 0);
      cover(end.line, 0, end.column);
      if (
        lines[start.line - 1]?.slice(0, start.column).trim() === "{" &&
        lines[end.line - 1]?.slice(end.column).trim() === "}"
      ) {
        own.add(start.line);
      }
    }
  }

  for (const [line, { end, outside }] of boundaries) {
    const before = outside.trim();
    const after = lines[line - 1]?.slice(end).trim() ?? "";
    if ((before === "" && after === "") || (before === "{" && after === "}")) own.add(line);
  }
  return own;
}

function isStrongExpression(
  expression: Expression,
  hasSemicolon: boolean,
  hasJsxCode: boolean,
): boolean {
  switch (expression.type) {
    case "ChainExpression":
      return isStrongExpression(expression.expression, hasSemicolon, hasJsxCode);
    case "AwaitExpression":
    case "NewExpression":
    case "UpdateExpression":
    case "ArrowFunctionExpression":
      return true;
    case "JSXElement":
    case "JSXFragment":
      return hasJsxCode;
    case "CallExpression":
      return (
        expression.callee.type !== "Identifier" ||
        hasSemicolon ||
        expression.arguments.some(
          (argument) =>
            argument.type === "ArrowFunctionExpression" || argument.type === "FunctionExpression",
        )
      );
    case "AssignmentExpression":
      return hasSemicolon || expression.left.type === "MemberExpression";
    default:
      return false;
  }
}

function isStrongStatement(
  statement: Statement,
  hasSemicolon: boolean,
  hasJsxCode: boolean,
): boolean {
  switch (statement.type) {
    case "ReturnStatement":
    case "ThrowStatement":
      return hasSemicolon || !!(statement.argument && statement.argument.type !== "Identifier");
    case "ExpressionStatement":
      return isStrongExpression(statement.expression, hasSemicolon, hasJsxCode);
    case "BlockStatement":
      return statement.body.some((child) => isStrongStatement(child, hasSemicolon, hasJsxCode));
    default:
      return STRONG_STATEMENTS.has(statement.type);
  }
}

function parseBody(code: string): Program["body"] {
  try {
    const result = parseSync("comment.tsx", code);
    return result.errors.length === 0 ? result.program.body : [];
  } catch {
    // fail-open: A parser failure leaves this comment inconclusive, so linting can continue.
    return [];
  }
}

function hasStrongStatement(
  body: readonly Statement[],
  hasSemicolon: boolean,
  hasJsxCode: boolean,
): boolean {
  return (
    body.every((statement) => statement.type !== "EmptyStatement") &&
    body.some((statement) => isStrongStatement(statement, hasSemicolon, hasJsxCode))
  );
}

function isCode(text: string): boolean {
  if (text.length < 3 || !CODE_PUNCTUATION.test(text)) return false;
  if (isToolMarker(text) || /^https?:\/\//.test(text)) return false;

  const hasSemicolon = /;\s*(?:\n|$)/.test(text);
  const hasJsxCode = JSX_CODE.test(text);
  if (hasStrongStatement(parseBody(text), hasSemicolon, hasJsxCode)) return true;

  const functionBody = parseBody(`async function wrapped() {\n${text}\n}`);
  const fn = functionBody[0];
  if (
    fn?.type === "FunctionDeclaration" &&
    functionBody.length === 1 &&
    fn.body &&
    hasStrongStatement(fn.body.body, hasSemicolon, hasJsxCode)
  ) {
    return true;
  }

  const classBody = parseBody(`class Wrapped {\n${text}\n}`);
  const cls = classBody[0];
  if (
    cls?.type === "ClassDeclaration" &&
    classBody.length === 1 &&
    cls.body.body.some(
      (member) =>
        (member.type === "MethodDefinition" && member.value.body) ||
        (member.type === "PropertyDefinition" && member.value && hasSemicolon),
    )
  ) {
    return true;
  }

  if (!hasJsxCode) return false;
  const jsxBody = parseBody(`<>\n${text}\n</>`);
  const jsx = jsxBody[0];
  if (
    jsxBody.length !== 1 ||
    jsx?.type !== "ExpressionStatement" ||
    jsx.expression.type !== "JSXFragment"
  ) {
    return false;
  }
  const { children } = jsx.expression;
  return (
    children.some(
      (child) => child.type === "JSXElement" || child.type === "JSXExpressionContainer",
    ) && children.every((child) => child.type !== "JSXText" || child.value.trim() === "")
  );
}

export const noCommentedOutCode: RuleModule = {
  meta: {
    type: "problem",
    docs: { description: "Disallow commented-out code", url: docsUrl(RULE) },
    schema: [],
    messages: {
      commentedOutCode: message(RULE, {
        violation: "This comment contains code that has been commented out.",
        fix: "Delete the commented-out code. Use git history to recover old code. Move examples into documentation or tests.",
        exemption:
          "Use a lint config override reviewed by the owner for files that need to keep commented-out code.",
      }),
    },
  },
  create(context) {
    return {
      Program() {
        const { sourceCode } = context;
        const comments = sourceCode
          .getAllComments()
          .filter((comment) => comment.type !== "Shebang");
        if (comments.length === 0) return;
        const own = ownCommentLines(comments, sourceCode.lines);

        for (let index = 0; index < comments.length; index++) {
          const first = comments[index];
          if (!first || !own.has(first.loc.start.line) || isToolMarker(first.value)) continue;
          let last = first;
          let text = first.value;
          if (first.type === "Block") {
            if (text.startsWith("*") && !text.startsWith("**")) continue;
            text = text.replace(/^[^\S\r\n\u2028\u2029]*\*+ ?/gm, "");
          } else {
            const lines = [text];
            for (let next = comments[index + 1]; next; next = comments[index + 1]) {
              const line = next.loc.start.line;
              if (
                next.type !== "Line" ||
                line !== last.loc.end.line + 1 ||
                !own.has(line) ||
                isToolMarker(next.value)
              ) {
                break;
              }
              lines.push(next.value);
              last = next;
              index++;
            }
            text = lines.join("\n");
          }
          if (isCode(text.trim())) {
            context.report({
              loc: { start: first.loc.start, end: last.loc.end },
              messageId: "commentedOutCode",
            });
          }
        }
      },
    };
  },
};
