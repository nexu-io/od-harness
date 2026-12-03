// Every od/* rule against its cases under ESLint's RuleTester with typescript-eslint's parser.
// This pins the expected diagnostics; test/oxlint-conformance.test.ts checks Oxlint matches them.
import tsParser from "@od-harness/ts-eslint-parser";
import { RuleTester, type Rule } from "eslint";
import { describe, it } from "vitest";
import plugin from "../src/plugin/index.ts";
import { normalizeValid } from "./rules/case-helpers.ts";
import { ruleCases } from "./rules/index.ts";

RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;

const ruleTester = new RuleTester({
  languageOptions: {
    parser: tsParser,
    parserOptions: { ecmaFeatures: { jsx: true } },
  },
});

for (const [name, cases] of Object.entries(ruleCases)) {
  const rule = plugin.rules[name];
  if (!rule) throw new Error(`no rule od/${name}`);
  ruleTester.run(`od/${name}`, rule as unknown as Rule.RuleModule, {
    valid: cases.valid.map(normalizeValid),
    invalid: cases.invalid.map((c) => ({ ...normalizeValid(c), errors: c.errors })),
  });
}
