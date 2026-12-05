// od/no-raw-storage: direct localStorage / sessionStorage access outside the storage wrapper.
// Ported from the linter evaluation prototype, plus: shadowed locals and type-only mentions are
// not reported; `window["localStorage"]` and destructuring from a global object are.
import type { TSESTree } from "@typescript-eslint/types";
import { CONFIG_EXEMPTION, docsUrl, message } from "../meta.ts";
import type { RuleOptions } from "../rule-options.ts";
import type { Node, RuleContext, RuleListener, RuleModule } from "../types.ts";
import { isGlobalName, isGlobalObject, isInTypePosition, staticString } from "../utils/ast.ts";

const RULE = "no-raw-storage";
const STORAGE_NAMES: ReadonlySet<string> = new Set(["localStorage", "sessionStorage"]);

/** Parents of an identifier that is a name, not a reference to the global. */
const DECLARATION_PARENTS = new Set([
  "ImportSpecifier",
  "ImportDefaultSpecifier",
  "ImportNamespaceSpecifier",
  "ExportSpecifier",
  "TSPropertySignature",
  "TSQualifiedName",
  "TSEnumMember",
  "LabeledStatement",
  "BreakStatement",
  "ContinueStatement",
]);

/** Class and object members whose non-computed key is a name. */
const KEYED_PARENTS = new Set([
  "Property",
  "MethodDefinition",
  "PropertyDefinition",
  "AccessorProperty",
  "TSAbstractMethodDefinition",
  "TSAbstractPropertyDefinition",
  "TSAbstractAccessorProperty",
]);

/** The name of a destructured property (`{ localStorage }`, `{ ["localStorage"]: s }`). */
function keyName(property: TSESTree.Property): string | null {
  if (!property.computed && property.key.type === "Identifier") return property.key.name;
  return staticString(property.key);
}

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
    const options = (context.options[0] ?? {}) as RuleOptions[typeof RULE];
    const wrapper = options.wrapper
      ? `the wrapper in ${options.wrapper}`
      : "the repository's storage wrapper";

    function report(node: Node, name: string): void {
      context.report({ node, messageId: "rawStorage", data: { name, wrapper } });
    }

    /** `const { localStorage: s } = window`: report each storage key taken from a global. */
    function checkDestructuring(pattern: Node, init: Node | null | undefined): void {
      if (pattern.type !== "ObjectPattern" || !init || !isGlobalObject(context, init)) return;
      for (const property of pattern.properties) {
        if (property.type !== "Property") continue;
        const name = keyName(property);
        if (name !== null && STORAGE_NAMES.has(name)) report(property.key, name);
      }
    }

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
            KEYED_PARENTS.has(parent.type) &&
            (parent as { key: Node }).key === node &&
            !(parent as { computed: boolean }).computed &&
            !(parent.type === "Property" && parent.shorthand)
          ) {
            return;
          }
          // A destructuring target is a binding; reads from a global are checked on the pattern.
          if (parent.type === "Property" && parent.parent?.type === "ObjectPattern") {
            if (parent.value === node || !parent.computed) return;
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
        report(node, node.name);
      },
      MemberExpression(node: TSESTree.MemberExpression) {
        // `window["localStorage"]`, `globalThis[`sessionStorage`]`.
        if (!node.computed) return;
        const name = staticString(node.property);
        if (name === null || !STORAGE_NAMES.has(name)) return;
        if (isGlobalObject(context, node.object)) report(node.property, name);
      },
      VariableDeclarator(node: TSESTree.VariableDeclarator) {
        checkDestructuring(node.id, node.init);
      },
      AssignmentExpression(node: TSESTree.AssignmentExpression) {
        checkDestructuring(node.left, node.right);
      },
      AssignmentPattern(node: TSESTree.AssignmentPattern) {
        checkDestructuring(node.left, node.right);
      },
    };
  },
};
