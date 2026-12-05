// od/no-raw-fetch: calling the global fetch() outside the API client layer.
import type { TSESTree } from "@typescript-eslint/types";
import { CONFIG_EXEMPTION, docsUrl, message } from "../meta.ts";
import type { RuleOptions } from "../rule-options.ts";
import type { RuleContext, RuleListener, RuleModule } from "../types.ts";
import { isGlobalName, isGlobalObject, propertyName, unwrap } from "../utils/ast.ts";

const RULE = "no-raw-fetch";

export const noRawFetch: RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow the global fetch() outside the API client layer",
      url: docsUrl(RULE),
    },
    schema: [
      {
        type: "object",
        properties: { client: { type: "string" } },
        additionalProperties: false,
      },
    ],
    messages: {
      rawFetch: message(RULE, {
        violation:
          "raw fetch() call outside the API client layer (no shared auth, base URL, error mapping or retries).",
        fix: "call the endpoint through {{client}}; if the endpoint is missing there, add a typed function for it in the client first.",
        exemption: CONFIG_EXEMPTION,
      }),
    },
  },
  create(context: RuleContext): RuleListener {
    const options = (context.options[0] ?? {}) as RuleOptions[typeof RULE];
    const client = options.client ? `the API client in ${options.client}` : "the typed API client";
    return {
      CallExpression(node: TSESTree.CallExpression) {
        const callee = unwrap(node.callee);
        if (!callee) return;
        const isRaw =
          (callee.type === "Identifier" &&
            callee.name === "fetch" &&
            isGlobalName(context, callee, "fetch")) ||
          (callee.type === "MemberExpression" &&
            propertyName(callee) === "fetch" &&
            isGlobalObject(context, callee.object));
        if (isRaw) context.report({ node, messageId: "rawFetch", data: { client } });
      },
    };
  },
};
