// Plugin metadata, rule docs and presets stay consistent with each other.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import plugin, { VERSION } from "../src/plugin/index.ts";
import { DOCS_BASE } from "../src/plugin/meta.ts";
import { ruleCases } from "./rules/index.ts";

const root = path.resolve(import.meta.dirname, "..");
const readJson = <T>(file: string): T =>
  JSON.parse(readFileSync(path.join(root, file), "utf8")) as T;
const rules = Object.keys(plugin.rules).toSorted();
const PRESETS = ["base", "platform-boundary", "product"] as const;
// Oxlint's React Compiler-derived correctness rules: off in base, on in the opt-in react-compiler
// preset (docs/decisions/0002-react-compiler-rules.md).
const REACT_COMPILER_RULES = [
  "react/refs",
  "react/set-state-in-effect",
  "react/immutability",
  "react/preserve-manual-memoization",
  "react/purity",
  "react/use-memo",
  "react/incompatible-library",
  "react/static-components",
];

describe("plugin", () => {
  it("version matches package.json", () => {
    expect(VERSION).toBe(readJson<{ version: string }>("package.json").version);
    expect(plugin.meta).toEqual({ name: "od", version: VERSION });
  });

  it("every rule has RuleTester cases with valid and invalid entries", () => {
    expect(Object.keys(ruleCases).toSorted()).toEqual(rules);
    for (const name of rules) {
      expect(ruleCases[name]?.valid.length, name).toBeGreaterThan(0);
      expect(ruleCases[name]?.invalid.length, name).toBeGreaterThan(0);
    }
  });

  it("docs/rules holds one page per rule and nothing else", () => {
    expect(readdirSync(path.join(root, "docs/rules")).toSorted()).toEqual(
      rules.map((name) => `${name}.md`),
    );
  });

  describe.each(rules)("od/%s", (name) => {
    const rule = plugin.rules[name];
    it("has a docs page at the URL its messages link to", () => {
      const url = `${DOCS_BASE}/${name}.md`;
      expect(rule?.meta.docs.url).toBe(url);
      const doc = readFileSync(path.join(root, "docs/rules", `${name}.md`), "utf8");
      expect(doc.startsWith(`# od/${name}\n`)).toBe(true);
      for (const section of [
        "## What it reports",
        "## Why",
        "## How to fix",
        "## Exemptions",
        "## Options",
      ]) {
        expect(doc, section).toContain(section);
      }
    });

    it("writes every message in three parts with the docs link", () => {
      for (const text of Object.values(rule?.meta.messages ?? {})) {
        expect(text).toMatch(
          new RegExp(`^Violation: .+ Fix: .+ Exemption: .+ Docs: ${DOCS_BASE}/${name}\\.md$`),
        );
      }
    });

    it("declares an options schema that is plain JSON", () => {
      const schema = rule?.meta.schema;
      expect(JSON.parse(JSON.stringify(schema))).toEqual(schema);
    });
  });
});

describe("presets", () => {
  it("each preset binds the plugins to dist and extends its rule set", () => {
    const od = { name: "od", specifier: "../dist/plugin.mjs" };
    const comments = { name: "eslint-comments", specifier: "../dist/eslint-comments.mjs" };
    for (const name of PRESETS) {
      expect(readJson(`presets/${name}.json`)).toEqual({
        extends: [`./rules/${name}.json`],
        jsPlugins: name === "base" ? [od, comments] : [od],
      });
      expect(readJson(`presets/rules/${name}.json`), name).not.toHaveProperty("jsPlugins");
    }
  });

  it("every od rule is in a preset, and presets only name existing rules", () => {
    const enabled = new Set<string>();
    for (const name of PRESETS) {
      const preset = readJson<{ rules: Record<string, unknown> }>(`presets/rules/${name}.json`);
      for (const id of Object.keys(preset.rules).filter((key) => key.startsWith("od/"))) {
        expect(rules, id).toContain(id.slice(3));
        enabled.add(id.slice(3));
      }
    }
    expect([...enabled].toSorted()).toEqual(rules);
  });

  it("base forbids disabling od/*, rules-of-hooks and its guards inline, reports unused directives and fails on warnings", () => {
    const base = readJson<{ rules: Record<string, unknown>; options: unknown }>(
      "presets/rules/base.json",
    );
    expect(base.options).toEqual({ reportUnusedDisableDirectives: "error", denyWarnings: true });
    // Native rules are matched bare (`rules-of-hooks` also covers `<any prefix>/rules-of-hooks`).
    expect(base.rules["eslint-comments/no-restricted-disable"]).toEqual([
      "error",
      "od/*",
      "eslint-comments/*",
      "rules-of-hooks",
      "no-abusive-eslint-disable",
    ]);
    expect(base.rules["unicorn/no-abusive-eslint-disable"]).toBe("error");
    expect(base.rules["react/rules-of-hooks"]).toBe("error");
    expect(base.rules["react/exhaustive-deps"]).toBe("error");
  });

  it("base turns off selected React Compiler rules and the opt-in preset enables the compiler checks", () => {
    const base = readJson<{ rules: Record<string, unknown> }>("presets/rules/base.json");
    for (const id of [
      ...REACT_COMPILER_RULES,
      "react/exhaustive-effect-dependencies",
      "react/hooks",
      "react/memo-dependencies",
    ]) {
      expect(base.rules[id], id).toBe("off");
    }
    expect(base.rules).not.toHaveProperty("react/capitalized-calls");
    expect(readJson("presets/react-compiler.json")).toEqual({
      plugins: ["react"],
      rules: Object.fromEntries(
        [...REACT_COMPILER_RULES, "react/unsupported-syntax"].map((id) => [id, "error"]),
      ),
    });
  });

  it("this repository also turns on what od-platform does: import, vitest, suspicious, no-explicit-any, no-cycle", () => {
    const own = readJson<{
      plugins?: string[];
      categories?: Record<string, string>;
      rules?: Record<string, unknown>;
    }>(".oxlintrc.json");
    expect(own.plugins).toEqual(expect.arrayContaining(["import", "vitest"]));
    expect(own.categories).toMatchObject({ suspicious: "error" });
    expect(own.rules).toMatchObject({
      "typescript/no-explicit-any": "error",
      "import/no-cycle": "error",
    });
  });

  it("this repository lints itself with the base rule set", () => {
    const own = readJson<{ extends: string[]; jsPlugins: unknown[] }>(".oxlintrc.json");
    expect(own.extends).toEqual(["./presets/rules/base.json"]);
    expect(own.jsPlugins).toEqual([
      { name: "od", specifier: "./src/plugin/index.ts" },
      { name: "eslint-comments", specifier: "./src/eslint-comments/index.ts" },
    ]);
    expect(existsSync(path.join(root, "presets/rules/base.json"))).toBe(true);
  });
});
