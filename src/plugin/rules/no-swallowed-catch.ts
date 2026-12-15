// od/no-swallowed-catch: errors that disappear without a trace: a `catch` block that is empty or
// only returns a constant (`catch { return null; }`), or a rejection handler that only produces
// one (`.catch(() => null)`, `.then(ok, () => false)`). Cleanup calls (close, cancel, rm, …) may
// fail silently, and `// fail-open: <reason>` marks a deliberate, explained exception.
import type { TSESTree } from "@typescript-eslint/types";
import { docsUrl, message } from "../meta.ts";
import type { RuleOptions } from "../rule-options.ts";
import type { Comment, Node, RuleContext, RuleListener, RuleModule } from "../types.ts";
import {
  calleeName,
  definitionOf,
  propertyName,
  someNode,
  staticString,
  unwrap,
} from "../utils/ast.ts";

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

/**
 * A value that carries nothing about the error: no value, a literal (`null`, `false`, `0`, `""`),
 * `undefined`, `void …`, a template without expressions, `{}` or `[]`.
 */
function isConstant(input: Node | null | undefined): boolean {
  const node = unwrap(input);
  if (!node) return true;
  switch (node.type) {
    case "Literal":
      return !("regex" in node && node.regex);
    case "Identifier":
      return node.name === "undefined";
    case "UnaryExpression":
      return node.operator === "void" || (node.operator === "-" && isConstant(node.argument));
    case "TemplateLiteral":
      return node.expressions.length === 0;
    case "ObjectExpression":
      return node.properties.length === 0;
    case "ArrayExpression":
      return node.elements.length === 0;
    default:
      return false;
  }
}

/** Statements without effect: `;` and empty blocks. */
function isInert(statement: Node): boolean {
  if (statement.type === "EmptyStatement") return true;
  return statement.type === "BlockStatement" && statement.body.every(isInert);
}

/** The sole effective statement, null for an empty block, or undefined for multiple statements. */
function onlyStatement(block: TSESTree.BlockStatement): Node | null | undefined {
  const statements = block.body.filter((s) => !isInert(s));
  if (statements.length === 0) return null;
  if (statements.length > 1) return undefined;
  const [statement] = statements;
  return statement?.type === "BlockStatement" ? onlyStatement(statement) : statement;
}

function isSwallowedValue(input: Node | null | undefined): boolean {
  return isConstant(input) && (staticString(input)?.length ?? 0) === 0;
}

function swallows(statement: Node | null | undefined): boolean {
  return (
    statement === null ||
    (statement?.type === "ReturnStatement" && isSwallowedValue(statement.argument))
  );
}

function returnsBoolean(statement: Node | undefined, value: boolean): boolean {
  if (statement?.type !== "ReturnStatement") return false;
  const argument = unwrap(statement.argument);
  return argument?.type === "Literal" && argument.value === value;
}

function isChainedCall(callee: Node): boolean {
  let target = unwrap(callee);
  while (target?.type === "MemberExpression") target = unwrap(target.object);
  return target?.type === "CallExpression" || target?.type === "NewExpression";
}

/** Only an awaited invocation of the named Node utility can extend the probe shape. */
function isPromisified(context: RuleContext, call: TSESTree.CallExpression): boolean {
  const factory = unwrap(call.callee);
  if (
    factory?.type !== "CallExpression" ||
    factory.arguments.length !== 1 ||
    factory.arguments[0]?.type !== "Identifier"
  )
    return false;
  const specifier = definitionOf(context, factory.callee)?.node;
  if (
    specifier?.type !== "ImportSpecifier" ||
    specifier.imported.type !== "Identifier" ||
    specifier.imported.name !== "promisify"
  )
    return false;
  const source = specifier.parent?.source?.value;
  return source === "node:util" || source === "util";
}

function isProbePredicate(
  tryBlock: TSESTree.BlockStatement,
  catchBlock: TSESTree.BlockStatement,
  context: RuleContext,
  allowPromisified: boolean,
): boolean {
  const [probe, success] = tryBlock.body;
  if (
    tryBlock.body.length !== 2 ||
    probe?.type !== "ExpressionStatement" ||
    !returnsBoolean(success, true) ||
    catchBlock.body.length !== 1 ||
    !returnsBoolean(catchBlock.body[0], false)
  ) {
    return false;
  }
  let expression = unwrap(probe.expression);
  const awaited = expression?.type === "AwaitExpression";
  if (expression?.type === "AwaitExpression") expression = unwrap(expression.argument);
  if (expression?.type !== "CallExpression") return false;
  return !someNode(
    expression,
    context.sourceCode.visitorKeys,
    (node) =>
      node.type === "AssignmentExpression" ||
      node.type === "UpdateExpression" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression" ||
      (node.type === "CallExpression" &&
        isChainedCall(node.callee) &&
        !(node === expression && awaited && allowPromisified && isPromisified(context, node))),
  );
}

function isSwallowingHandler(input: Node | undefined): boolean {
  const fn = unwrap(input);
  if (!fn || (fn.type !== "ArrowFunctionExpression" && fn.type !== "FunctionExpression")) {
    return false;
  }
  if (fn.body.type !== "BlockStatement") return isSwallowedValue(fn.body);
  return swallows(onlyStatement(fn.body));
}

/** The rejection handler of `.catch(handler)` or `.then(onFulfilled, handler)`. */
function rejectionHandler(node: TSESTree.CallExpression): [Node, string] | null {
  const callee = unwrap(node.callee);
  if (!callee || callee.type !== "MemberExpression") return null;
  const method = propertyName(callee);
  if (method === "catch" && node.arguments[0]) {
    return [node.arguments[0], "this .catch() handler"];
  }
  if (method === "then" && node.arguments[1]) {
    return [node.arguments[1], "this .then() rejection handler"];
  }
  return null;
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
        properties: {
          allowPromisifiedProbes: { type: "boolean" },
          cleanupCallees: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      swallowed: message(RULE, {
        violation:
          "{{what}} discards the error without logging, reporting or rethrowing it, so failures (including failed writes) vanish silently.",
        fix: "log with context and report it to telemetry, return an explicit error result, or rethrow.",
        exemption:
          "when ignoring the error is genuinely correct, put a `// fail-open: <reason>` comment inside the handler or on the line of (or just above) the catch; best-effort cleanup calls (close, cancel, rm, …) are allowed without a comment. Inline disable comments are rejected.",
      }),
    },
  },
  create(context: RuleContext): RuleListener {
    const options = (context.options[0] ?? {}) as RuleOptions[typeof RULE];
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
        const statement = onlyStatement(node.body);
        if (!swallows(statement)) return;
        const tryStatement = node.parent;
        if (
          tryStatement?.type === "TryStatement" &&
          isProbePredicate(
            tryStatement.block,
            node.body,
            context,
            options.allowPromisifiedProbes === true,
          )
        ) {
          return;
        }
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
        const what =
          statement === null
            ? "this empty catch block"
            : "this catch block, which only returns a constant,";
        context.report({ node, messageId: "swallowed", data: { what } });
      },
      CallExpression(node: TSESTree.CallExpression) {
        const found = rejectionHandler(node);
        if (!found) return;
        const [handler, what] = found;
        if (!isSwallowingHandler(handler)) return;
        const callee = unwrap(node.callee) as TSESTree.MemberExpression;
        if (isCleanupCall(callee.object)) return;
        if (hasFailOpen(handler, callee.property.loc.start.line)) return;
        context.report({ node: handler, messageId: "swallowed", data: { what } });
      },
    };
  },
};
