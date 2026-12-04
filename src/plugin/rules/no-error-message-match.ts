// od/no-error-message-match: business or telemetry decisions made by matching error message
// text (`msg.includes('timed out')`, `err.message === '...'`, `/econnreset/.test(lower)`).
import type { TSESTree } from "@typescript-eslint/types";
import { CONFIG_EXEMPTION, docsUrl, message } from "../meta.ts";
import type { Node, RuleContext, RuleListener, RuleModule } from "../types.ts";
import {
  calledFunction,
  calleeName,
  compileRegExp,
  definitionOf,
  isSimpleDeclarator,
  propertyName,
  staticString,
  unwrap,
} from "../utils/ast.ts";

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
/** Functions that return message text by name: `getErrorMessage(e)`, `archiveErrorMessage(err)`. */
const MESSAGE_GETTER = /err(?:or)?_?(?:msg|message|text)$/i;

interface Options {
  identifierPattern?: string;
  errorPattern?: string;
  trackAliases?: boolean;
}

/** The identifier a parameter binds: `x` or `x = default`. */
function parameterName(param: Node | undefined): Node | null {
  if (param?.type === "Identifier") return param;
  if (param?.type === "AssignmentPattern" && param.left.type === "Identifier") return param.left;
  return null;
}

function isVariableDeclarator(node: Node): node is TSESTree.VariableDeclarator {
  return node.type === "VariableDeclarator";
}

function isDestructuredFromErrorCall(node: Node, errRe: RegExp): boolean {
  if (!isVariableDeclarator(node)) return false;
  const init = unwrap(node.init);
  if (init?.type !== "CallExpression") return false;
  return init.arguments.some((argument) => {
    const arg = unwrap(argument);
    return arg?.type === "Identifier" && errRe.test(arg.name);
  });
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
    // Aliases follow scopes. A variable holds message text when its declaration does
    // (`const lower = String(e).toLowerCase()`); a parameter when a same-file call passes message
    // text to it (`isOutage(lower)`). A destructured field falls back to the file's alias names
    // only when initialized from a call that receives an `errorPattern` identifier
    // (`const { text } = fields(e)`); imports never fall back.
    /** Simple declarators whose value is message text. */
    const aliases = new Set<Node>();
    /** Their names. */
    const aliasNames = new Set<string>();
    /** Identifiers of parameters that receive message text. */
    const messageParams = new Set<Node>();

    function isAlias(node: TSESTree.Identifier): boolean {
      const def = definitionOf(context, node);
      if (!def) return false;
      if (isSimpleDeclarator(def.node)) return aliases.has(def.node);
      if (def.type === "Parameter") return messageParams.has(def.name);
      if (def.type === "Variable" && isDestructuredFromErrorCall(def.node, errRe)) {
        return aliasNames.has(node.name);
      }
      return false;
    }

    /** An expression holding error message text. */
    function isMessage(input: Node | null | undefined): boolean {
      const node = unwrap(input);
      if (!node) return false;
      switch (node.type) {
        case "MemberExpression":
          return propertyName(node) === "message";
        case "Identifier":
          return idRe.test(node.name) || isAlias(node);
        case "CallExpression": {
          const callee = unwrap(node.callee);
          if (callee?.type === "MemberExpression" && TRANSFORMS.has(propertyName(callee) ?? "")) {
            return isMessage(callee.object);
          }
          if (callee?.type === "Identifier" && callee.name === "String") {
            const arg = unwrap(node.arguments[0]);
            return (arg?.type === "Identifier" && errRe.test(arg.name)) || isMessage(arg);
          }
          return callee !== null && MESSAGE_GETTER.test(calleeName(callee) ?? "");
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
    const declarators: TSESTree.VariableDeclarator[] = [];
    const calls: [TSESTree.CallExpression, TSESTree.FunctionLike][] = [];

    /** One round of alias collection; true when it found a new alias or message parameter. */
    function collect(): boolean {
      let grew = false;
      for (const node of declarators) {
        if (aliases.has(node) || !isMessage(node.init)) continue;
        aliases.add(node);
        aliasNames.add((node.id as TSESTree.Identifier).name);
        grew = true;
      }
      for (const [call, fn] of calls) {
        call.arguments.forEach((arg, index) => {
          const param = parameterName(fn.params[index]);
          if (!param || messageParams.has(param) || !isMessage(arg)) return;
          messageParams.add(param);
          grew = true;
        });
      }
      return grew;
    }
    return {
      VariableDeclarator(node: TSESTree.VariableDeclarator) {
        if (trackAliases && node.id.type === "Identifier" && node.init) declarators.push(node);
      },
      CallExpression(node: TSESTree.CallExpression) {
        pending.push(node);
        if (!trackAliases || node.arguments.length === 0) return;
        const fn = calledFunction(context, node);
        if (fn) calls.push([node, fn]);
      },
      BinaryExpression(node: TSESTree.BinaryExpression) {
        if (EQ_OPS.has(node.operator)) pending.push(node);
      },
      // Aliases may be declared after the code that uses them, and build on each other in any
      // order (`const lower = text.toLowerCase()` above `const text = err.message`): collect them
      // until nothing changes, then decide.
      "Program:exit"() {
        let grew = true;
        while (grew) grew = collect();
        for (const node of pending) {
          if (node.type === "BinaryExpression") {
            const left = node.left as Node;
            // Equality with "" asks whether there is a message, not what it says.
            const wording = (other: Node): boolean => {
              const text = staticString(other);
              return text !== null && text !== "";
            };
            if (
              (isMessage(left) && wording(node.right)) ||
              (isMessage(node.right) && wording(left))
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
