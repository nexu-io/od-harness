import type { TSESTree } from "@typescript-eslint/types";
import { CONFIG_EXEMPTION, docsUrl, message } from "../meta.ts";
import type { RuleOptions } from "../rule-options.ts";
import type { Node, RuleContext, RuleListener, RuleModule } from "../types.ts";

const RULE = "no-product-token";
const DEFAULT_PRODUCTS = ["opengame", "openmotion"];
const SEPARATORS = /[^\p{L}\p{N}]+/u;
const ACRONYM_BOUNDARY = /(\p{Lu})(\p{Lu}\p{Ll})/gu;
const CAMEL_BOUNDARY = /([\p{Ll}\p{Nd}])(\p{Lu})/gu;

export const noProductToken: RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow product name tokens in platform code",
      url: docsUrl(RULE),
    },
    schema: [
      {
        type: "object",
        properties: {
          products: { type: "array", items: { type: "string" } },
          allow: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      productToken: message(RULE, {
        violation: 'platform code names the product token "{{product}}".',
        fix: "put product-specific data in the product manifest (open-design.json) or registry, or expose the difference as a capability. Have the product supply it so platform code works for any product.",
        exemption: `${CONFIG_EXEMPTION} For approved compatibility data, use \`allow\` for exact strings.`,
      }),
    },
  },
  create(context: RuleContext): RuleListener {
    const options = (context.options[0] ?? {}) as RuleOptions[typeof RULE];
    const products = new Set((options.products ?? DEFAULT_PRODUCTS).map((id) => id.toLowerCase()));
    products.delete("");
    if (products.size === 0) return {};

    let maxProductLength = 0;
    for (const product of products) maxProductLength = Math.max(maxProductLength, product.length);
    const allow = new Set(options.allow);
    const reported = new Set<number>();

    function findProduct(value: string): string | undefined {
      const tokens = value
        .replace(ACRONYM_BOUNDARY, "$1 $2")
        .replace(CAMEL_BOUNDARY, "$1 $2")
        .split(SEPARATORS)
        .filter(Boolean);
      for (const start of tokens.keys()) {
        let joined = "";
        for (let end = start; end < tokens.length; end++) {
          joined += tokens[end] ?? "";
          const product = joined.toLowerCase();
          if (products.has(product)) return product;
          if (product.length >= maxProductLength) break;
        }
      }
      return undefined;
    }

    function check(node: Node, value: string): void {
      // Shorthand keys and values can share a source position.
      const start = node.range[0];
      if (reported.has(start)) return;
      const product = findProduct(value);
      if (product === undefined) return;
      reported.add(start);
      context.report({ node, messageId: "productToken", data: { product } });
    }

    return {
      Literal(node: TSESTree.Literal) {
        if (typeof node.value !== "string") return;
        // ESLint decodes JSX entities, while Oxlint exposes them as written.
        const value = node.parent?.type === "JSXAttribute" ? node.raw.slice(1, -1) : node.value;
        if (!allow.has(value)) check(node, value);
      },
      TemplateElement(node: TSESTree.TemplateElement) {
        const value = node.value.cooked ?? node.value.raw;
        if (!allow.has(value)) check(node, value);
      },
      Identifier(node: TSESTree.Identifier) {
        check(node, node.name);
      },
      PrivateIdentifier(node: TSESTree.PrivateIdentifier) {
        check(node, node.name);
      },
      JSXAttribute(node: TSESTree.JSXAttribute) {
        const name = node.name;
        check(
          name,
          name.type === "JSXNamespacedName"
            ? `${name.namespace.name}:${name.name.name}`
            : name.name,
        );
      },
      JSXText(node: TSESTree.JSXText) {
        check(node, node.raw);
      },
    };
  },
};
