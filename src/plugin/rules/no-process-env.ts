// od/no-process-env: reading process.env outside the env registry module.
import type { TSESTree } from "@typescript-eslint/types";
import { CONFIG_EXEMPTION, docsUrl, message } from "../meta.ts";
import type { RuleContext, RuleListener, RuleModule } from "../types.ts";
import { isGlobalName, propertyName, unwrap } from "../utils/ast.ts";

const RULE = "no-process-env";

interface Options {
  registry?: string;
}

export const noProcessEnv: RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow process.env outside the env registry",
      url: docsUrl(RULE),
    },
    schema: [
      {
        type: "object",
        properties: { registry: { type: "string" } },
        additionalProperties: false,
      },
    ],
    messages: {
      processEnv: message(RULE, {
        violation:
          "process.env is read outside the env registry, so the variable has no declared type, default, owner or documentation, and parsing drifts between call sites.",
        fix: "declare the variable once in {{registry}} (name, type, default, description) and import the typed value from there.",
        exemption: CONFIG_EXEMPTION,
      }),
    },
  },
  create(context: RuleContext): RuleListener {
    const options = (context.options[0] ?? {}) as Options;
    const registry = options.registry
      ? `the env registry (${options.registry})`
      : "the env registry module";
    return {
      MemberExpression(node: TSESTree.MemberExpression) {
        if (propertyName(node) !== "env") return;
        const object = unwrap(node.object);
        if (object?.type !== "Identifier" || object.name !== "process") return;
        if (!isGlobalName(context, object, "process")) return;
        context.report({ node, messageId: "processEnv", data: { registry } });
      },
    };
  },
};
