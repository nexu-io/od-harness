// od/no-cjk-literal: Chinese/Japanese/Korean text in source string literals, template literals
// and JSX text. User-facing copy belongs in the i18n catalogs; logs and errors are English.
import type { TSESTree } from "@typescript-eslint/types";
import { docsUrl, message } from "../meta.ts";
import type { RuleOptions } from "../rule-options.ts";
import type { Node, RuleContext, RuleListener, RuleModule } from "../types.ts";
import { compileRegExp, isInTypePosition, isModuleSource } from "../utils/ast.ts";
import { inDataField } from "../utils/data-field.ts";

const RULE = "no-cjk-literal";
const DEFAULT_PATTERN =
  "[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}]";

export const noCjkLiteral: RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow CJK text in source literals outside the i18n catalogs",
      url: docsUrl(RULE),
    },
    schema: [
      {
        type: "object",
        properties: {
          ignoreFields: { type: "array", items: { type: "string" } },
          pattern: { type: "string" },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      cjk: message(RULE, {
        violation:
          "CJK text in a source literal: {{sample}}. Copy hard-coded in code skips translation review and cannot follow the user's locale.",
        fix: "move user-facing copy into the i18n catalog (every supported locale) and render it with `t('<key>')`; write logs, error messages and identifiers in English.",
        exemption:
          "i18n catalogs, tests and fixtures are excluded by the lint config (`ignorePatterns` / `overrides`, owner review); inline disable comments are rejected and existing debt stays in oxlint-suppressions.json.",
      }),
    },
  },
  create(context: RuleContext): RuleListener {
    const options = (context.options[0] ?? {}) as RuleOptions[typeof RULE];
    const fields = new Set(options.ignoreFields);
    const re = compileRegExp(options.pattern ?? DEFAULT_PATTERN, "u", "pattern");

    function check(node: Node, text: string): void {
      const match = re.exec(text);
      if (!match || inDataField(node, fields)) return;
      const start = Math.max(0, match.index - 8);
      const sample = JSON.stringify(text.slice(start, match.index + 12).trim());
      context.report({ node, messageId: "cjk", data: { sample } });
    }

    return {
      Literal(node: TSESTree.Literal) {
        if (typeof node.value !== "string") return;
        if (isModuleSource(node) || isInTypePosition(node)) return;
        check(node, node.value);
      },
      TemplateLiteral(node: TSESTree.TemplateLiteral) {
        if (isInTypePosition(node)) return;
        check(node, node.quasis.map((q) => q.value.cooked ?? q.value.raw).join("${}"));
      },
      JSXText(node: TSESTree.JSXText) {
        check(node, node.value);
      },
    };
  },
};
