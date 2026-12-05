// od/no-api-path-literal: hand-written API paths (`'/motion-api/games/' + id`) outside the client.
import type { TSESTree } from "@typescript-eslint/types";
import { CONFIG_EXEMPTION, docsUrl, message } from "../meta.ts";
import type { RuleOptions } from "../rule-options.ts";
import type { Node, RuleContext, RuleListener, RuleModule } from "../types.ts";
import { isInTypePosition, isModuleSource } from "../utils/ast.ts";

const RULE = "no-api-path-literal";
const DEFAULT_PREFIXES = ["/api/", "/motion-api/"];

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
      if (prefix !== null) {
        context.report({ node, messageId: "apiPath", data: { prefix: `"${prefix}"`, client } });
      }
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
