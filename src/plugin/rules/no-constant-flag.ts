// od/no-constant-flag: module-level `const xxxEnabled = true` style feature toggles that live in
// code instead of the flag registry.
import type { TSESTree } from "@typescript-eslint/types";
import { docsUrl, message } from "../meta.ts";
import type { RuleOptions } from "../rule-options.ts";
import type { Node, RuleContext, RuleListener, RuleModule } from "../types.ts";
import { compileRegExp, unwrap } from "../utils/ast.ts";

const RULE = "no-constant-flag";
const DEFAULT_PATTERN = [
  "[A-Za-z0-9]*(?:Enabled|Disabled|Flag)",
  "[A-Z0-9_]*_(?:ENABLED|DISABLED|FLAG)",
  "(?:ENABLE|DISABLE|FEATURE|FF|SHOW|HIDE|USE)_[A-Z0-9_]+",
  "(?:enable|disable|show|hide)[A-Z][A-Za-z0-9]*",
]
  .map((alt) => `(?:${alt})`)
  .join("|");

/** `true`, `false`, `!0`, `!1`, possibly wrapped in `as const` / `satisfies`. */
function booleanValue(input: Node | null | undefined): string | null {
  const node = unwrap(input);
  if (!node) return null;
  if (node.type === "Literal" && typeof node.value === "boolean") return String(node.value);
  if (node.type === "UnaryExpression" && node.operator === "!") {
    const arg = unwrap(node.argument);
    if (arg?.type === "Literal" && (arg.value === 0 || arg.value === 1)) {
      return String(!arg.value);
    }
  }
  return null;
}

export const noConstantFlag: RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow module-level constant feature flags",
      url: docsUrl(RULE),
    },
    schema: [
      {
        type: "object",
        properties: { pattern: { type: "string" } },
        additionalProperties: false,
      },
    ],
    messages: {
      constantFlag: message(RULE, {
        violation:
          "`{{name}} = {{value}}` is a feature toggle hard-coded at module level: it has no owner or expiry, cannot be switched per environment, and the dead branch stays in the bundle.",
        fix: "register the flag in the feature-flag registry (owner, expiry date, default off) and read it from there; if the decision is final, delete the constant and the branch it guards.",
        exemption:
          "none inline (disable comments are rejected). A constant that is not a toggle should be renamed so it does not read like one.",
      }),
    },
  },
  create(context: RuleContext): RuleListener {
    const options = (context.options[0] ?? {}) as RuleOptions[typeof RULE];
    const re = compileRegExp(`^(?:${options.pattern ?? DEFAULT_PATTERN})$`, "", "pattern");

    return {
      VariableDeclaration(node: TSESTree.VariableDeclaration) {
        if (node.kind !== "const") return;
        const parent = node.parent;
        const moduleLevel =
          parent?.type === "Program" ||
          (parent?.type === "ExportNamedDeclaration" && parent.parent?.type === "Program");
        if (!moduleLevel) return;
        for (const declarator of node.declarations) {
          if (declarator.id.type !== "Identifier" || !re.test(declarator.id.name)) continue;
          const value = booleanValue(declarator.init);
          if (value === null) continue;
          context.report({
            node: declarator,
            messageId: "constantFlag",
            data: { name: declarator.id.name, value },
          });
        }
      },
    };
  },
};
