// od/no-swallowed-catch: errors that disappear without a trace: an empty `catch {}` block, or
// `.catch(() => null | undefined | false | {} | [])`. Cleanup calls (close, cancel, rm, …) may
// fail silently, and `// fail-open: <reason>` marks a deliberate, explained exception.
import type { TSESTree } from "@typescript-eslint/types";
import { docsUrl, message } from "../meta.ts";
import type { Comment, Node, RuleContext, RuleListener, RuleModule } from "../types.ts";
import { calleeName, propertyName, unwrap } from "../utils/ast.ts";

const RULE = "no-swallowed-catch";
const FAIL_OPEN = /^\s*fail-open:\s*\S/;
const DEFAULT_CLEANUP = [
  "abort",
  "cancel",
  "close",
  "destroy",
  "disconnect",
  "dispose",
  "kill",
  "release",
  "removeItem",
  "revokeObjectURL",
  "rm",
  "rmSync",
  "rmdir",
  "rmdirSync",
  "terminate",
  "unlink",
  "unlinkSync",
];

interface Options {
  cleanupCallees?: string[];
}

/** `null`, `undefined`, `void 0`, `false`, `{}` or `[]`. */
function isEmptyValue(input: Node | null | undefined): boolean {
  const node = unwrap(input);
  if (!node) return true;
  if (node.type === "Literal") return node.value === null || node.value === false;
  if (node.type === "Identifier") return node.name === "undefined";
  if (node.type === "UnaryExpression") return node.operator === "void";
  if (node.type === "ObjectExpression") return node.properties.length === 0;
  if (node.type === "ArrayExpression") return node.elements.length === 0;
  return false;
}

function isSwallowingHandler(input: Node | undefined): boolean {
  const fn = unwrap(input);
  if (!fn || (fn.type !== "ArrowFunctionExpression" && fn.type !== "FunctionExpression")) {
    return false;
  }
  if (fn.body.type !== "BlockStatement") return isEmptyValue(fn.body);
  const statements = fn.body.body;
  if (statements.length === 0) return true;
  const only = statements[0];
  return statements.length === 1 && only?.type === "ReturnStatement" && isEmptyValue(only.argument);
}

export const noSwallowedCatch: RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow catch blocks and .catch() handlers that silently discard errors",
      url: docsUrl(RULE),
    },
    schema: [
      {
        type: "object",
        properties: { cleanupCallees: { type: "array", items: { type: "string" } } },
        additionalProperties: false,
      },
    ],
    messages: {
      swallowed: message(RULE, {
        violation:
          "{{what}} discards the error without logging, reporting or rethrowing it, so failures (including failed writes) vanish silently.",
        fix: "handle it: log with context and report it to telemetry, return an explicit error result, or rethrow; if the caller can proceed, say why in code.",
        exemption:
          "when ignoring the error is genuinely correct, put a `// fail-open: <reason>` comment inside the handler or on the line of (or just above) the catch; best-effort cleanup calls (close, cancel, rm, …) are allowed without a comment. Inline disable comments are rejected.",
      }),
    },
  },
  create(context: RuleContext): RuleListener {
    const options = (context.options[0] ?? {}) as Options;
    const cleanup = new Set(options.cleanupCallees ?? DEFAULT_CLEANUP);
    let failOpen: Comment[] | null = null;

    function failOpenComments(): Comment[] {
      failOpen ??= context.sourceCode.getAllComments().filter((c) => FAIL_OPEN.test(c.value));
      return failOpen;
    }

    /** A `fail-open:` comment inside `inside`, or on `line` / the line before it. */
    function hasFailOpen(inside: Node, line: number): boolean {
      return failOpenComments().some(
        (c) =>
          (c.range[0] >= inside.range[0] && c.range[1] <= inside.range[1]) ||
          c.loc.end.line === line ||
          c.loc.end.line === line - 1,
      );
    }

    function isCleanupCall(input: Node | null | undefined): boolean {
      let node = unwrap(input);
      if (node?.type === "AwaitExpression") node = unwrap(node.argument);
      if (node?.type === "UnaryExpression" && node.operator === "void")
        node = unwrap(node.argument);
      if (!node || node.type !== "CallExpression") return false;
      const name = calleeName(node.callee);
      return name !== null && cleanup.has(name);
    }

    return {
      CatchClause(node: TSESTree.CatchClause) {
        if (node.body.body.length > 0) return;
        const tryStatement = node.parent;
        if (
          tryStatement?.type === "TryStatement" &&
          tryStatement.block.body.length > 0 &&
          tryStatement.block.body.every(
            (s) => s.type === "ExpressionStatement" && isCleanupCall(s.expression),
          )
        ) {
          return;
        }
        if (hasFailOpen(node.body, node.loc.start.line)) return;
        context.report({ node, messageId: "swallowed", data: { what: "this empty catch block" } });
      },
      CallExpression(node: TSESTree.CallExpression) {
        const callee = unwrap(node.callee);
        if (!callee || callee.type !== "MemberExpression" || propertyName(callee) !== "catch")
          return;
        const handler = node.arguments[0];
        if (!handler || !isSwallowingHandler(handler)) return;
        if (isCleanupCall(callee.object)) return;
        if (hasFailOpen(handler, callee.property.loc.start.line)) return;
        context.report({
          node: handler,
          messageId: "swallowed",
          data: { what: "this .catch() handler" },
        });
      },
    };
  },
};
