// od/no-error-message-match: business or telemetry decisions made by matching error message
// text (`msg.includes('timed out')`, `err.message === '...'`, `/econnreset/.test(lower)`).
import type { TSESTree } from "@typescript-eslint/types";
import { CONFIG_EXEMPTION, docsUrl, message } from "../meta.ts";
import type { Node, RuleContext, RuleListener, RuleModule } from "../types.ts";
import { calleeName, compileRegExp, propertyName, staticString, unwrap } from "../utils/ast.ts";

const RULE = "no-error-message-match";
const DEFAULT_IDENTIFIERS = "^(?:msg|err(?:or)?_?(?:msg|message|text))$";
const DEFAULT_ERROR_NAMES = "^(?:e|err|error|ex|exc|exception|cause)$";
const MATCH_METHODS = new Set(["includes", "startsWith", "endsWith", "indexOf", "match", "search"]);
const TRANSFORMS = new Set([
  "toLowerCase",
  "toUpperCase",
  "toLocaleLowerCase",
  "toLocaleUpperCase",
  "trim",
  "trimStart",
  "trimEnd",
  "normalize",
]);
const EQ_OPS = new Set(["===", "!==", "==", "!="]);

interface Options {
  identifierPattern?: string;
  errorPattern?: string;
  trackAliases?: boolean;
}

function isRegex(node: Node | undefined): boolean {
  const n = unwrap(node);
  return n?.type === "Literal" && "regex" in n && n.regex !== undefined;
}

export const noErrorMessageMatch: RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow decisions based on matching error message text",
      url: docsUrl(RULE),
    },
    schema: [
      {
        type: "object",
        properties: {
          identifierPattern: { type: "string" },
          errorPattern: { type: "string" },
          trackAliases: { type: "boolean" },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      messageMatch: message(RULE, {
        violation:
          "this decision depends on the wording of an error message; when the producer rewords it, the branch (or the telemetry attribution) silently stops matching.",
        fix: "give the error a stable machine-readable signal at the source (an error `code`, a typed error class checked with instanceof, or a structured result) and branch on that.",
        exemption: `adapters for third-party errors that expose nothing but text belong in one module that maps them to codes; ${CONFIG_EXEMPTION}`,
      }),
    },
  },
  create(context: RuleContext): RuleListener {
    const options = (context.options[0] ?? {}) as Options;
    const idRe = compileRegExp(
      options.identifierPattern ?? DEFAULT_IDENTIFIERS,
      "i",
      "identifierPattern",
    );
    const errRe = compileRegExp(options.errorPattern ?? DEFAULT_ERROR_NAMES, "", "errorPattern");
    const trackAliases = options.trackAliases !== false;
    const aliases = new Set<string>();

    /** An expression holding error message text. */
    function isMessage(input: Node | null | undefined): boolean {
      const node = unwrap(input);
      if (!node) return false;
      switch (node.type) {
        case "MemberExpression":
          return propertyName(node) === "message";
        case "Identifier":
          return idRe.test(node.name) || aliases.has(node.name);
        case "CallExpression": {
          const callee = unwrap(node.callee);
          if (callee?.type === "MemberExpression" && TRANSFORMS.has(propertyName(callee) ?? "")) {
            return isMessage(callee.object);
          }
          if (callee?.type === "Identifier" && callee.name === "String") {
            const arg = unwrap(node.arguments[0]);
            return (arg?.type === "Identifier" && errRe.test(arg.name)) || isMessage(arg);
          }
          return false;
        }
        case "LogicalExpression":
          return isMessage(node.left);
        case "ConditionalExpression":
          return isMessage(node.consequent) || isMessage(node.alternate);
        default:
          return false;
      }
    }

    function report(node: Node): void {
      context.report({ node, messageId: "messageMatch" });
    }

    const pending: Node[] = [];
    return {
      VariableDeclarator(node: TSESTree.VariableDeclarator) {
        if (trackAliases && node.id.type === "Identifier" && isMessage(node.init)) {
          aliases.add(node.id.name);
        }
      },
      CallExpression(node: TSESTree.CallExpression) {
        pending.push(node);
      },
      BinaryExpression(node: TSESTree.BinaryExpression) {
        if (EQ_OPS.has(node.operator)) pending.push(node);
      },
      // Aliases may be declared after the function that uses them, so decide at the end.
      "Program:exit"() {
        for (const node of pending) {
          if (node.type === "BinaryExpression") {
            const left = node.left as Node;
            if (
              (isMessage(left) && staticString(node.right) !== null) ||
              (isMessage(node.right) && staticString(left) !== null)
            ) {
              report(node);
            }
            continue;
          }
          if (node.type !== "CallExpression") continue;
          const callee = unwrap(node.callee);
          const method = callee ? calleeName(callee) : null;
          if (callee?.type !== "MemberExpression" || method === null) continue;
          const arg = node.arguments[0];
          if (MATCH_METHODS.has(method)) {
            if ((staticString(arg) !== null || isRegex(arg)) && isMessage(callee.object)) {
              report(node);
            }
          } else if (method === "test" && isRegex(callee.object) && isMessage(arg)) {
            report(node);
          }
        }
      },
    };
  },
};
