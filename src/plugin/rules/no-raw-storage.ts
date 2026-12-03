// od/no-raw-storage: direct localStorage / sessionStorage access outside the storage wrapper.
// Ported from the linter evaluation prototype, plus: shadowed locals and type-only mentions are
// not reported.
import type { TSESTree } from "@typescript-eslint/types";
import { CONFIG_EXEMPTION, docsUrl, message } from "../meta.ts";
import type { RuleContext, RuleListener, RuleModule } from "../types.ts";
import { isGlobalName, isGlobalObject, isInTypePosition } from "../utils/ast.ts";

const RULE = "no-raw-storage";
const STORAGE_NAMES = new Set(["localStorage", "sessionStorage"]);

interface Options {
  wrapper?: string;
}

const DECLARATION_PARENTS = new Set([
  "ImportSpecifier",
  "ImportDefaultSpecifier",
  "ImportNamespaceSpecifier",
  "ExportSpecifier",
  "TSPropertySignature",
  "TSQualifiedName",
  "LabeledStatement",
]);

export const noRawStorage: RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow localStorage / sessionStorage outside the storage wrapper",
      url: docsUrl(RULE),
    },
    schema: [
      {
        type: "object",
        properties: { wrapper: { type: "string" } },
        additionalProperties: false,
      },
    ],
    messages: {
      rawStorage: message(RULE, {
        violation:
          "direct use of {{name}} bypasses the storage wrapper (no key prefixing, no quota or privacy-mode handling).",
        fix: "read and write through {{wrapper}}; once products run in the shell, use the shell SDK storage capability, which prefixes keys per product.",
        exemption: CONFIG_EXEMPTION,
      }),
    },
  },
  create(context: RuleContext): RuleListener {
    const options = (context.options[0] ?? {}) as Options;
    const wrapper = options.wrapper
      ? `the wrapper in ${options.wrapper}`
      : "the repository's storage wrapper";

    return {
      Identifier(node: TSESTree.Identifier) {
        if (!STORAGE_NAMES.has(node.name)) return;
        const parent = node.parent;
        if (!parent) return;
        if (parent.type === "MemberExpression" && parent.property === node) {
          // `window.localStorage` counts; `foo.localStorage` does not.
          if (parent.computed || !isGlobalObject(context, parent.object)) return;
        } else {
          if (DECLARATION_PARENTS.has(parent.type)) return;
          if (
            (parent.type === "Property" ||
              parent.type === "MethodDefinition" ||
              parent.type === "PropertyDefinition") &&
            parent.key === node &&
            !(parent.type === "Property" && parent.shorthand)
          ) {
            return;
          }
          if (parent.type === "VariableDeclarator" && parent.id === node) return;
          if (
            (parent.type === "FunctionDeclaration" ||
              parent.type === "FunctionExpression" ||
              parent.type === "ArrowFunctionExpression") &&
            parent.params.includes(node)
          ) {
            return;
          }
          if (isInTypePosition(node)) return;
          if (!isGlobalName(context, node, node.name)) return;
        }
        context.report({ node, messageId: "rawStorage", data: { name: node.name, wrapper } });
      },
    };
  },
};
