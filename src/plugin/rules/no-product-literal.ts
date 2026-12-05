// od/no-product-literal: code that branches on product identity (`product === "opengame"`,
// `currentProductId() === …`, `case "openmotion":`) instead of asking the manifest or a capability.
import type { TSESTree } from "@typescript-eslint/types";
import { CONFIG_EXEMPTION, docsUrl, message } from "../meta.ts";
import type { RuleOptions } from "../rule-options.ts";
import type { Node, RuleContext, RuleListener, RuleModule } from "../types.ts";
import { calleeName, staticString, unwrap } from "../utils/ast.ts";

const RULE = "no-product-literal";
const EQ_OPS = new Set(["===", "!==", "==", "!="]);
const DEFAULT_PRODUCTS: readonly string[] = ["opengame", "openmotion"];
const DEFAULT_ACCESSORS: readonly string[] = ["currentProductId"];

export const noProductLiteral: RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow branching on product identity literals",
      url: docsUrl(RULE),
    },
    schema: [
      {
        type: "object",
        properties: {
          products: { type: "array", items: { type: "string" } },
          accessors: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      productLiteral: message(RULE, {
        violation: "code branches on product identity ({{what}}).",
        fix: "describe the difference in the product manifest (open-design.json) or the product registry and read it from there, or check a capability; platform code must work for any product without naming one.",
        exemption: CONFIG_EXEMPTION,
      }),
    },
  },
  create(context: RuleContext): RuleListener {
    const options = (context.options[0] ?? {}) as RuleOptions[typeof RULE];
    const products = new Set(options.products ?? DEFAULT_PRODUCTS);
    const accessors = new Set(options.accessors ?? DEFAULT_ACCESSORS);

    function productLiteral(node: Node): string | null {
      const value = staticString(node);
      return value !== null && products.has(value) ? value : null;
    }

    function accessorCall(node: Node): string | null {
      const n = unwrap(node);
      if (!n || n.type !== "CallExpression") return null;
      const name = calleeName(n.callee);
      return name !== null && accessors.has(name) ? name : null;
    }

    return {
      BinaryExpression(node: TSESTree.BinaryExpression) {
        if (!EQ_OPS.has(node.operator)) return;
        const literal = productLiteral(node.left) ?? productLiteral(node.right);
        const accessor = accessorCall(node.left) ?? accessorCall(node.right);
        if (literal === null && accessor === null) return;
        const what = literal !== null ? `"${literal}"` : `${accessor}()`;
        context.report({ node, messageId: "productLiteral", data: { what } });
      },
      SwitchStatement(node: TSESTree.SwitchStatement) {
        const accessor = accessorCall(node.discriminant);
        for (const c of node.cases) {
          const literal = c.test ? productLiteral(c.test) : null;
          if (literal !== null) {
            context.report({
              node: c,
              messageId: "productLiteral",
              data: { what: `"${literal}"` },
            });
          }
        }
        if (accessor !== null && !node.cases.some((c) => c.test && productLiteral(c.test))) {
          context.report({
            node: node.discriminant,
            messageId: "productLiteral",
            data: { what: `${accessor}()` },
          });
        }
      },
    };
  },
};
