// od/no-api-path-literal: hand-written API paths (`'/motion-api/games/' + id`) outside the client.
import type { TSESTree } from "@typescript-eslint/types";
import { CONFIG_EXEMPTION, docsUrl, message } from "../meta.ts";
import type { RuleOptions } from "../rule-options.ts";
import type { Node, RuleContext, RuleListener, RuleModule } from "../types.ts";
import {
  calleeName,
  isInTypePosition,
  isModuleSource,
  propertyName,
  staticString,
  unwrap,
} from "../utils/ast.ts";

const RULE = "no-api-path-literal";
const DEFAULT_PREFIXES = ["/api/", "/motion-api/"];
const ROUTE_METHODS = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "head",
  "options",
  "connect",
  "trace",
  "all",
  "use",
  "route",
  "on",
]);
const ROUTER_NAMES = new Set(["app", "router", "routes", "server", "hono", "fastify"]);
const CLIENT_NAMES = new Set(["axios", "ky", "client"]);
const HANDLER_REFERENCES = new Set([
  "Identifier",
  "MemberExpression",
  "CallExpression",
  "ArrayExpression",
  "SpreadElement",
]);
const HTTP_METHOD = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|CONNECT|TRACE)$/i;
const EQUALITY_OPERATORS = new Set(["==", "===", "!=", "!=="]);

function isHttpMethod(node: Node | null): boolean {
  const method = staticString(node);
  return method !== null && HTTP_METHOD.test(method);
}

function isRouteRegistration(
  node: Node,
  call: TSESTree.CallExpression,
  callee: TSESTree.MemberExpression,
): boolean {
  const method = propertyName(callee);
  if (method === null || !ROUTE_METHODS.has(method)) return false;

  const pathIndex = method === "on" ? 1 : 0;
  if (call.arguments[pathIndex] !== node) return false;
  if (method === "on") {
    const verbs = unwrap(call.arguments[0]);
    const hasHttpMethod =
      verbs?.type === "ArrayExpression"
        ? verbs.elements.length > 0 && verbs.elements.every(isHttpMethod)
        : isHttpMethod(verbs);
    if (!hasHttpMethod) return false;
  }

  const receiver = calleeName(callee.object);
  if (receiver !== null && CLIENT_NAMES.has(receiver)) return false;
  const namedRouter = receiver !== null && ROUTER_NAMES.has(receiver);
  if (method === "route") return namedRouter;

  return call.arguments.slice(pathIndex + 1).some((argument) => {
    const handler = unwrap(argument);
    return (
      handler !== null &&
      (handler.type === "ArrowFunctionExpression" ||
        handler.type === "FunctionExpression" ||
        (namedRouter && HANDLER_REFERENCES.has(handler.type)))
    );
  });
}

function isPathname(node: Node): boolean {
  const value = unwrap(node);
  if (!value) return false;
  return value.type === "Identifier"
    ? value.name === "pathname"
    : propertyName(value) === "pathname";
}

function isRouteDefinition(node: Node): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (parent.type === "BinaryExpression" && EQUALITY_OPERATORS.has(parent.operator)) {
    return (
      (parent.left === node && isPathname(parent.right)) ||
      (parent.right === node && isPathname(parent.left))
    );
  }
  if (parent.type === "SwitchCase" && parent.test === node) {
    return parent.parent?.type === "SwitchStatement" && isPathname(parent.parent.discriminant);
  }
  if (parent.type !== "CallExpression") return false;
  const callee = unwrap(parent.callee);
  if (callee?.type !== "MemberExpression") return false;
  if (propertyName(callee) === "startsWith") {
    return parent.arguments[0] === node && isPathname(callee.object);
  }
  return isRouteRegistration(node, parent, callee);
}

export const noApiPathLiteral: RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow API path literals outside the API client layer",
      url: docsUrl(RULE),
    },
    schema: [
      {
        type: "object",
        properties: {
          prefixes: { type: "array", items: { type: "string" } },
          client: { type: "string" },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      apiPath: message(RULE, {
        violation:
          "API path literal starting with {{prefix}} outside the API client layer; when the backend prefix or parameters change, every copy has to be found by hand.",
        fix: "build the URL with a helper in {{client}} (add one if it does not exist) and call that helper.",
        exemption: CONFIG_EXEMPTION,
      }),
    },
  },
  create(context: RuleContext): RuleListener {
    const options = (context.options[0] ?? {}) as RuleOptions[typeof RULE];
    const prefixes = options.prefixes ?? DEFAULT_PREFIXES;
    const client = options.client ? `the API client in ${options.client}` : "the typed API client";

    function matchPrefix(text: string): string | null {
      for (const prefix of prefixes) {
        const bare = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
        if (text.startsWith(prefix) || text === bare) return prefix;
      }
      return null;
    }

    function check(node: Node, text: string): void {
      if (isModuleSource(node) || isInTypePosition(node)) return;
      const prefix = matchPrefix(text);
      if (prefix === null) return;
      if (staticString(node) !== null && isRouteDefinition(node)) return;
      context.report({ node, messageId: "apiPath", data: { prefix: `"${prefix}"`, client } });
    }

    return {
      Literal(node: TSESTree.Literal) {
        if (typeof node.value === "string") check(node, node.value);
      },
      TemplateLiteral(node: TSESTree.TemplateLiteral) {
        const first = node.quasis[0];
        if (first) check(node, first.value.cooked ?? first.value.raw);
      },
    };
  },
};
