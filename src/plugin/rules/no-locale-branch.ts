// od/no-locale-branch: a branch whose condition is derived from the locale and that hard-codes
// copy in one of its arms. Ported from the linter evaluation prototype (identical hits under
// ESLint and Oxlint).
import { CONFIG_EXEMPTION, docsUrl, message } from "../meta.ts";
import type { TSESTree } from "@typescript-eslint/types";
import type { Node, RuleContext, RuleListener, RuleModule } from "../types.ts";
import { compileRegExp, someNode, unwrap } from "../utils/ast.ts";

const RULE = "no-locale-branch";
const DEFAULT_ALIAS_PATTERN = "^is(Zh|Chinese|Cn|CN|En|English)$";
const PREDICATE_METHODS = new Set(["startsWith", "endsWith", "includes"]);
const EQ_OPS = new Set(["===", "!==", "==", "!="]);

interface Options {
  trackAliases?: boolean;
  aliasPattern?: string;
}

function isStringish(node: Node): boolean {
  if (node.type === "Literal" && typeof node.value === "string") return node.value.trim() !== "";
  if (node.type === "TemplateLiteral") {
    return node.quasis.some((q) => (q.value.cooked ?? q.value.raw).trim() !== "");
  }
  if (node.type === "JSXText") return node.value.trim() !== "";
  return false;
}

export const noLocaleBranch: RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow hard-coded copy in branches derived from the locale",
      url: docsUrl(RULE),
    },
    schema: [
      {
        type: "object",
        properties: {
          trackAliases: { type: "boolean" },
          aliasPattern: { type: "string" },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      localeBranch: message(RULE, {
        violation:
          "this branch picks hard-coded copy by locale (isZh / locale === ... / startsWith('zh')).",
        fix: "render the text with `t('<key>')` from useI18n() and add the key to the i18n catalog for every supported locale; never branch on the locale to choose copy.",
        exemption: `values that are not copy (URLs, format strings) belong in a locale-keyed table, not a branch; ${CONFIG_EXEMPTION}`,
      }),
    },
  },
  create(context: RuleContext): RuleListener {
    const options = (context.options[0] ?? {}) as Options;
    const trackAliases = options.trackAliases !== false;
    const aliasRe = compileRegExp(
      options.aliasPattern ?? DEFAULT_ALIAS_PATTERN,
      "",
      "aliasPattern",
    );
    const visitorKeys = context.sourceCode.visitorKeys;
    const aliases = new Set<string>();
    const candidates: [Node, Node[]][] = [];

    function mentionsLocale(node: Node): boolean {
      return someNode(
        node,
        visitorKeys,
        (n) =>
          n.type === "Identifier" &&
          (n.name === "locale" || aliasRe.test(n.name) || aliases.has(n.name)),
      );
    }

    // `!`, `&&`, `||`, parentheses and TS wrappers are looked through. A bare mention such as
    // `/re/.test(locale)` does not count: only comparisons and startsWith/endsWith/includes.
    function isLocaleTest(input: Node | null | undefined): boolean {
      const node = unwrap(input);
      if (!node) return false;
      if (node.type === "Identifier") return aliasRe.test(node.name) || aliases.has(node.name);
      if (node.type === "UnaryExpression" && node.operator === "!") {
        return isLocaleTest(node.argument);
      }
      if (node.type === "LogicalExpression") {
        return isLocaleTest(node.left) || isLocaleTest(node.right);
      }
      const shaped =
        (node.type === "BinaryExpression" && EQ_OPS.has(node.operator)) ||
        (node.type === "CallExpression" &&
          node.callee.type === "MemberExpression" &&
          !node.callee.computed &&
          node.callee.property.type === "Identifier" &&
          PREDICATE_METHODS.has(node.callee.property.name));
      return shaped && mentionsLocale(node);
    }

    return {
      VariableDeclarator(node: TSESTree.VariableDeclarator) {
        if (trackAliases && node.id.type === "Identifier" && isLocaleTest(node.init)) {
          aliases.add(node.id.name);
        }
      },
      ConditionalExpression(node: TSESTree.ConditionalExpression) {
        candidates.push([node, [node.consequent, node.alternate]]);
      },
      IfStatement(node: TSESTree.IfStatement) {
        const branches: Node[] = [node.consequent];
        if (node.alternate) branches.push(node.alternate);
        candidates.push([node, branches]);
      },
      "Program:exit"() {
        for (const [node, branches] of candidates) {
          const test = (node as { test: Node }).test;
          if (!isLocaleTest(test)) continue;
          if (!branches.some((b) => someNode(b, visitorKeys, isStringish))) continue;
          context.report({ node: test, messageId: "localeBranch" });
        }
      },
    };
  },
};
