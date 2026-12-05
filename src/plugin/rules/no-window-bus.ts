// od/no-window-bus: using window/document as an untyped global event bus: dispatchEvent on a
// global object, `new CustomEvent(...)`, or listening for a custom (non-DOM) event name there.
import type { TSESTree } from "@typescript-eslint/types";
import { CONFIG_EXEMPTION, docsUrl, message } from "../meta.ts";
import type { RuleOptions } from "../rule-options.ts";
import type { Node, RuleContext, RuleListener, RuleModule } from "../types.ts";
import {
  findVariable,
  isGlobalName,
  isGlobalObject,
  propertyName,
  staticString,
  unwrap,
} from "../utils/ast.ts";

const RULE = "no-window-bus";
const LISTENER_METHODS = new Set(["addEventListener", "removeEventListener"]);
// Built-in DOM event names consist of letters only ("resize", "visibilitychange",
// "DOMContentLoaded"); names with ':' '-' '_' '.' or digits are application events.
const DOM_EVENT_NAME = /^[A-Za-z]+$/;

export const noWindowBus: RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow window/document as an untyped global event bus",
      url: docsUrl(RULE),
    },
    schema: [
      {
        type: "object",
        properties: { allowEvents: { type: "array", items: { type: "string" } } },
        additionalProperties: false,
      },
    ],
    messages: {
      windowBus: message(RULE, {
        violation:
          "{{what}} uses the global object as an event bus: untyped, no single owner, and nothing checks that every event has both a sender and a listener.",
        fix: "share the state through a typed store or context, or call the owning module's API directly; if a cross-app event is really needed, declare it in the event registry and use its typed emit/subscribe helpers.",
        exemption: `events declared in the registry can be listed in the rule's \`allowEvents\` option; ${CONFIG_EXEMPTION}`,
      }),
    },
  },
  create(context: RuleContext): RuleListener {
    const options = (context.options[0] ?? {}) as RuleOptions[typeof RULE];
    const allowed = new Set(options.allowEvents ?? []);

    function isGlobalTarget(node: Node): boolean {
      return isGlobalObject(context, node, ["document"]);
    }

    /** The event name when it is a string literal or a same-file string constant. */
    function eventName(arg: Node | undefined): string | null {
      const direct = staticString(arg);
      if (direct !== null) return direct;
      const id = unwrap(arg);
      if (!id || id.type !== "Identifier") return null;
      const def = findVariable(context, id, id.name)?.defs[0];
      if (!def || def.node.type !== "VariableDeclarator") return null;
      const declaration = def.node.parent;
      if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") return null;
      return staticString(def.node.init);
    }

    function report(node: Node, what: string): void {
      context.report({ node, messageId: "windowBus", data: { what } });
    }

    return {
      CallExpression(node: TSESTree.CallExpression) {
        const callee = unwrap(node.callee);
        if (!callee) return;
        let method: string | null = null;
        let target = "window";
        if (callee.type === "Identifier") {
          if (!isGlobalName(context, callee, callee.name)) return;
          method = callee.name;
        } else if (callee.type === "MemberExpression" && isGlobalTarget(callee.object)) {
          method = propertyName(callee);
          target = (unwrap(callee.object) as TSESTree.Identifier).name;
        }
        if (method === "dispatchEvent") {
          const event = unwrap(node.arguments[0]);
          const name = event?.type === "NewExpression" ? eventName(event.arguments[0]) : null;
          if (name !== null && allowed.has(name)) return;
          report(node, `${target}.dispatchEvent()`);
        } else if (method !== null && LISTENER_METHODS.has(method)) {
          const name = eventName(node.arguments[0]);
          if (name === null || DOM_EVENT_NAME.test(name) || allowed.has(name)) return;
          report(node, `${target}.${method}("${name}")`);
        }
      },
      NewExpression(node: TSESTree.NewExpression) {
        const callee = unwrap(node.callee);
        if (callee?.type !== "Identifier" || callee.name !== "CustomEvent") return;
        if (!isGlobalName(context, callee, "CustomEvent")) return;
        const name = eventName(node.arguments[0]);
        if (name !== null && allowed.has(name)) return;
        // `dispatchEvent(new CustomEvent(...))` is reported once, on the dispatch.
        const parent = node.parent;
        if (parent?.type === "CallExpression" && parent.arguments[0] === node) {
          const outer = unwrap(parent.callee);
          const dispatches =
            (outer?.type === "Identifier" && outer.name === "dispatchEvent") ||
            (outer?.type === "MemberExpression" &&
              propertyName(outer) === "dispatchEvent" &&
              isGlobalTarget(outer.object));
          if (dispatches) return;
        }
        report(node, "new CustomEvent()");
      },
    };
  },
};
