// od/no-locale-branch: a branch whose condition is derived from the locale and that hard-codes
// copy in one of its arms. Ported from the linter evaluation prototype (identical hits under
// ESLint and Oxlint).
import { CONFIG_EXEMPTION, docsUrl, message } from "../meta.ts";
import type { TSESTree } from "@typescript-eslint/types";
import type { RuleOptions } from "../rule-options.ts";
import type { Node, RuleContext, RuleListener, RuleModule } from "../types.ts";
import {
  compileRegExp,
  definitionOf,
  findVariable,
  isSimpleDeclarator,
  propertyName,
  someNode,
  staticString,
  unwrap,
} from "../utils/ast.ts";
import { inDataField } from "../utils/data-field.ts";

const RULE = "no-locale-branch";
const DEFAULT_ALIAS_PATTERN = "^is(Zh|Chinese|Cn|CN|En|English)$";
const PREDICATE_METHODS = new Set(["startsWith", "endsWith", "includes"]);
/** Matches whose result is a position, so they only become a test in a comparison. */
const INDEX_METHODS = new Set(["indexOf"]);
const EQ_OPS = new Set(["===", "!==", "==", "!="]);
/** Names written as constants: `DEFAULT_LOCALE`, and enum-like objects such as `Locale.ZhCN`. */
const CONSTANT_NAME = /^[A-Z][A-Z0-9_]*$/;
const TYPE_NAME = /^[A-Z]/;

type MethodCall = TSESTree.CallExpression & { callee: TSESTree.MemberExpression };

/** A call written `x.method(…)` of one of `methods`. */
function isCallOf(node: Node, methods: ReadonlySet<string>): node is MethodCall {
  return (
    node.type === "CallExpression" &&
    node.callee.type === "MemberExpression" &&
    !node.callee.computed &&
    node.callee.property.type === "Identifier" &&
    methods.has(node.callee.property.name)
  );
}

function isNullLiteral(input: Node): boolean {
  const node = unwrap(input);
  return node?.type === "Literal" && node.raw === "null";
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
          ignoreFields: { type: "array", items: { type: "string" } },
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
    const options = (context.options[0] ?? {}) as RuleOptions[typeof RULE];
    const fields = new Set(options.ignoreFields);
    const isCopy = (value: Node) => isStringish(value) && !inDataField(value, fields);
    const trackAliases = options.trackAliases !== false;
    const aliasRe = compileRegExp(
      options.aliasPattern ?? DEFAULT_ALIAS_PATTERN,
      "",
      "aliasPattern",
    );
    const visitorKeys = context.sourceCode.visitorKeys;
    /** Declarators of variables that hold a locale test (`const zh = locale.startsWith("zh")`). */
    const aliases = new Set<Node>();
    const candidates: [Node, Node[]][] = [];

    /** A reference to a tracked alias in scope (a same-named variable elsewhere is not one). */
    function isAlias(node: Node): boolean {
      if (aliases.size === 0) return false;
      const def = definitionOf(context, node);
      return def !== undefined && aliases.has(def.node);
    }

    function mentionsLocale(node: Node): boolean {
      return someNode(
        node,
        visitorKeys,
        (n) =>
          n.type === "Identifier" && (n.name === "locale" || aliasRe.test(n.name) || isAlias(n)),
      );
    }

    /** An imported binding (`zhCN`) or a static member chain on one (`locales.zhCN`). */
    function isImportedValue(input: Node): boolean {
      const node = unwrap(input);
      if (!node) return false;
      if (node.type === "Identifier") {
        return findVariable(context, node, node.name)?.defs[0]?.type === "ImportBinding";
      }
      if (node.type === "MemberExpression") {
        return propertyName(node) !== null && isImportedValue(node.object);
      }
      return false;
    }

    /** The initializer of the same-file `const` an identifier resolves to. */
    function constInit(node: TSESTree.Identifier): Node | null {
      const def = findVariable(context, node, node.name)?.defs[0];
      if (!def || !isSimpleDeclarator(def.node)) return null;
      const declaration = def.node.parent;
      if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") return null;
      return def.node.init;
    }

    /**
     * A fixed value to compare the locale with: a literal, a static template, a constant name
     * (`DEFAULT_LOCALE`, `Locale.ZhCN`), an imported binding or member on one (`zhCN`,
     * `locales.zhCN`), or a same-file `const` bound to a string.
     */
    function isFixed(input: Node): boolean {
      const node = unwrap(input);
      if (!node) return false;
      if (node.type === "Literal" || staticString(node) !== null) return true;
      if (isImportedValue(node)) return true;
      if (node.type === "MemberExpression") {
        const object = unwrap(node.object);
        return (
          object?.type === "Identifier" &&
          TYPE_NAME.test(object.name) &&
          propertyName(node) !== null
        );
      }
      if (node.type !== "Identifier") return false;
      return CONSTANT_NAME.test(node.name) || staticString(constInit(node)) !== null;
    }

    /**
     * A list that can be read in this file: a string, an array of fixed values, or a same-file
     * `const` bound to either. What an imported or computed list holds is unknown, and asking
     * whether the locale is in one (`SUPPORTED.includes(locale)`) is validation.
     */
    function isWrittenList(input: Node): boolean {
      let node = unwrap(input);
      if (node?.type === "Identifier") node = unwrap(constInit(node));
      if (node?.type === "ArrayExpression") {
        return node.elements.length > 0 && node.elements.every((e) => e !== null && isFixed(e));
      }
      return Boolean(staticString(node));
    }

    /**
     * `locale.startsWith("zh")` or `["zh-CN", "zh-TW"].includes(locale)` match the locale with
     * something fixed. `supported.includes(locale)` and `locale.startsWith(prefix)` match one
     * value with another, which picks no language.
     */
    function matchesFixed(call: MethodCall): boolean {
      const receiver = call.callee.object;
      const argument = call.arguments[0];
      if (!argument) return false;
      if (!mentionsLocale(receiver)) return mentionsLocale(argument) && isWrittenList(receiver);
      return !mentionsLocale(argument) && isFixed(argument);
    }

    /**
     * Whether comparing `input`, which mentions the locale, with `other` can ask which locale it
     * is. `typeof locale` and `locale.length` ask what kind of value it is; `""` and `null` ask
     * whether there is one (a call may return null for "no match": `locale.match(/^zh/)`); and
     * `indexOf` is a match like `includes`.
     */
    function asksWhichLocale(input: Node, other: Node): boolean {
      const subject = unwrap(input);
      if (!subject) return false;
      if (subject.type === "UnaryExpression" && subject.operator === "typeof") return false;
      if (subject.type === "MemberExpression" && propertyName(subject) === "length") return false;
      if (staticString(other) === "") return false;
      if (isNullLiteral(other)) return subject.type === "CallExpression";
      return !isCallOf(subject, INDEX_METHODS) || matchesFixed(subject);
    }

    /**
     * `locale === "zh-CN"` picks a language; `next === locale` and `value !== locale` only ask
     * whether two values are the same locale, whatever it is, so they do not count.
     */
    function comparesWithFixed(node: TSESTree.BinaryExpression): boolean {
      const left = node.left as Node;
      const leftMentions = mentionsLocale(left);
      if (leftMentions === mentionsLocale(node.right)) return false;
      const [subject, other] = leftMentions ? [left, node.right] : [node.right, left];
      return isFixed(other) && asksWhichLocale(subject, other);
    }

    // `!`, `&&`, `||`, parentheses and TS wrappers are looked through. A bare mention such as
    // `/re/.test(locale)` does not count: only comparisons with a fixed value and
    // startsWith/endsWith/includes against one.
    function isLocaleTest(input: Node | null | undefined): boolean {
      const node = unwrap(input);
      if (!node) return false;
      if (node.type === "Identifier") {
        return aliasRe.test(node.name) || isAlias(node);
      }
      if (node.type === "UnaryExpression" && node.operator === "!") {
        return isLocaleTest(node.argument);
      }
      if (node.type === "LogicalExpression") {
        return isLocaleTest(node.left) || isLocaleTest(node.right);
      }
      if (node.type === "BinaryExpression") {
        return EQ_OPS.has(node.operator) && comparesWithFixed(node);
      }
      return isCallOf(node, PREDICATE_METHODS) && matchesFixed(node);
    }

    const declarators: TSESTree.VariableDeclarator[] = [];
    return {
      VariableDeclarator(node: TSESTree.VariableDeclarator) {
        if (trackAliases && node.id.type === "Identifier" && node.init) declarators.push(node);
      },
      ConditionalExpression(node: TSESTree.ConditionalExpression) {
        candidates.push([node, [node.consequent, node.alternate]]);
      },
      IfStatement(node: TSESTree.IfStatement) {
        const branches: Node[] = [node.consequent];
        if (node.alternate) branches.push(node.alternate);
        candidates.push([node, branches]);
      },
      // Aliases may build on each other in any order: collect them until nothing changes.
      "Program:exit"() {
        for (let grew = true; grew;) {
          grew = false;
          for (const node of declarators) {
            if (aliases.has(node) || !isLocaleTest(node.init)) continue;
            aliases.add(node);
            grew = true;
          }
        }
        for (const [node, branches] of candidates) {
          const test = (node as { test: Node }).test;
          if (!isLocaleTest(test)) continue;
          if (!branches.some((b) => someNode(b, visitorKeys, isCopy))) continue;
          context.report({ node: test, messageId: "localeBranch" });
        }
      },
    };
  },
};
