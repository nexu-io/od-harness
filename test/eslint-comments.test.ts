// The eslint-comments wrapper keeps the upstream rules, clamps negative report columns, blocks
// guard-tampering / JS-vs-Rust directive mismatches, and turns malformed rule names into diagnostics.
// test/presets.test.ts checks the effect under Oxlint for every directive form and bypass vector.
import upstream from "@eslint-community/eslint-plugin-eslint-comments";
import { describe, expect, it } from "vitest";
import * as entry from "../src/eslint-comments/index.ts";
import { clampLoc, parseRustDirective, wrapRule } from "../src/eslint-comments/wrapper.ts";

const plugin = entry.default;

describe("eslint-comments wrapper", () => {
  it("exports the plugin and nothing else from the entry dist/eslint-comments.mjs is built from", () => {
    expect(Object.keys(entry)).toEqual(["default"]);
  });

  it("exposes every upstream rule under the plugin name eslint-comments", () => {
    expect(plugin.meta.name).toBe("eslint-comments");
    expect(Object.keys(plugin.rules).toSorted()).toEqual(Object.keys(upstream.rules).toSorted());
    for (const [name, rule] of Object.entries(plugin.rules)) {
      const upstreamMeta = upstream.rules[name]?.meta;
      if (name === "no-restricted-disable") {
        expect(rule.meta, name).toMatchObject(upstreamMeta ?? {});
        expect(rule.meta?.messages).toHaveProperty("invalidRuleName");
        expect(rule.meta?.messages).toHaveProperty("emptyRuleName");
      } else {
        expect(rule.meta, name).toBe(upstreamMeta);
      }
    }
  });

  it("parses directives following Oxlint Rust rules (Unicode whitespace, -- and ' - ' cutoffs)", () => {
    expect(parseRustDirective(" oxlint-disable-next-line\u0085od/no-raw-storage")).toEqual({
      prefix: "oxlint",
      kind: "disable-next-line",
      ruleList: "od/no-raw-storage",
      names: ["od/no-raw-storage"],
    });
    expect(parseRustDirective("\u0085eslint-disable rules-of-hooks--reason")).toEqual({
      prefix: "eslint",
      kind: "disable",
      ruleList: "rules-of-hooks",
      names: ["rules-of-hooks"],
    });
    expect(parseRustDirective(" oxlint-disable-next-line a, b - description here")).toEqual({
      prefix: "oxlint",
      kind: "disable-next-line",
      ruleList: "a, b",
      names: ["a", "b"],
    });
    expect(parseRustDirective(" oxlint-disable-next-line - just a description")).toEqual({
      prefix: "oxlint",
      kind: "disable-next-line",
      ruleList: "",
      names: [],
    });
    expect(parseRustDirective(" oxlint-disable-next-line od/no-raw-storage,")).toEqual({
      prefix: "oxlint",
      kind: "disable-next-line",
      ruleList: "od/no-raw-storage,",
      names: ["od/no-raw-storage"],
    });
    // U+FEFF is not Rust char::is_whitespace, nor are JSDoc / triple-slash comments directives.
    expect(parseRustDirective(" oxlint-disable-next-line\uFEFFod/no-raw-storage")).toBeNull();
    expect(parseRustDirective("* oxlint-disable-next-line od/no-raw-storage ")).toBeNull();
    expect(parseRustDirective("/ oxlint-disable-next-line od/no-raw-storage")).toBeNull();
  });

  it("turns a negative start column into a zero-width location at column 0", () => {
    const loc = { start: { line: 1, column: -1 }, end: { line: 1, column: 20 } };
    expect(clampLoc(loc)).toEqual({ start: { line: 1, column: 0 }, end: { line: 1, column: 0 } });
    expect(clampLoc({ line: 3, column: -1 })).toEqual({ line: 3, column: 0 });
    const end = { start: { line: 2, column: 4 }, end: { line: 2, column: -1 } };
    expect(clampLoc(end)).toEqual({ start: { line: 2, column: 4 }, end: { line: 2, column: 4 } });
    const valid = { start: { line: 1, column: 2 }, end: { line: 1, column: 9 } };
    expect(clampLoc(valid)).toBe(valid);
  });

  it("reports through a derived context that inherits everything else from a frozen one", () => {
    const reports: unknown[] = [];
    const context = Object.freeze({
      options: ["od/*"],
      report(descriptor: unknown) {
        reports.push(descriptor);
      },
    });
    let seenOptions: unknown;
    const rule = wrapRule({
      create(ctx) {
        seenOptions = (ctx as { options: unknown }).options;
        (ctx as { report(d: unknown): void }).report({
          loc: { start: { line: 1, column: -1 }, end: { line: 1, column: 5 } },
          message: "m",
        });
        return {};
      },
    });
    rule.create(context);
    expect(seenOptions).toEqual(["od/*"]);
    expect(reports).toEqual([
      { loc: { start: { line: 1, column: 0 }, end: { line: 1, column: 0 } }, message: "m" },
    ]);
  });
});
