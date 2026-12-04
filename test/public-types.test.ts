// The published types let a consumer use the plugin without casts: as an ESLint flat-config
// plugin, as an ESLint or Oxlint RuleTester rule, and by calling `create` with either runner's
// context. `pnpm typecheck` compiles this file, so a type that needs a cast again fails there.
import type { ESLint, Linter, Rule } from "eslint";
import type { RuleTester as OxlintRuleTester } from "oxlint/plugins-dev";
import { describe, expect, it } from "vitest";
import plugin, { type PluginRule, type RuleContextLike } from "../src/plugin/index.ts";

type OxlintRule = Parameters<OxlintRuleTester["run"]>[1];
type OxlintContext = Parameters<Extract<OxlintRule, { create: unknown }>["create"]>[0];

function ruleNamed(name: string): PluginRule {
  const rule = plugin.rules[name];
  if (!rule) throw new Error(`no rule od/${name}`);
  return rule;
}

const rule = ruleNamed("no-raw-storage");

// Each assignment below is the check: none of them compiles if the types need a cast.
const flatConfig: Linter.Config = { plugins: { od: plugin } };
const eslintPlugin: ESLint.Plugin = plugin;
const eslintRule: Rule.RuleModule = rule;
const oxlintRule: OxlintRule = rule;
const createWithEslint = (context: Rule.RuleContext): object => rule.create(context);
const createWithOxlint = (context: OxlintContext): object => rule.create(context);

describe("public types", () => {
  it("accept the plugin and its rules where ESLint and Oxlint expect them", () => {
    expect(flatConfig.plugins?.od).toBe(plugin);
    expect(eslintPlugin.rules).toBe(plugin.rules);
    expect([eslintRule, oxlintRule]).toEqual([rule, rule]);
    expect([typeof createWithEslint, typeof createWithOxlint]).toEqual(["function", "function"]);
  });

  it("let create be called with a plain context object", () => {
    const reports: object[] = [];
    const context: RuleContextLike = {
      id: "od/no-raw-storage",
      options: [],
      filename: "src/a.ts",
      cwd: "/repo",
      sourceCode: {},
      report: (descriptor) => reports.push(descriptor),
    };
    const listener = rule.create(context);
    expect(typeof listener.Identifier).toBe("function");
    expect(reports).toEqual([]);
  });
});
