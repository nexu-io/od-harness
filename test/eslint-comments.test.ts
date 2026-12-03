// The eslint-comments wrapper keeps the upstream rules and only moves negative report columns.
// test/presets.test.ts checks the effect under Oxlint for every rule-less directive form.
import upstream from "@eslint-community/eslint-plugin-eslint-comments";
import { describe, expect, it } from "vitest";
import plugin, { clampLoc, wrapRule } from "../src/eslint-comments/index.ts";

describe("eslint-comments wrapper", () => {
  it("exposes every upstream rule under the plugin name eslint-comments", () => {
    expect(plugin.meta.name).toBe("eslint-comments");
    expect(Object.keys(plugin.rules).sort()).toEqual(Object.keys(upstream.rules).sort());
    for (const [name, rule] of Object.entries(plugin.rules)) {
      expect(rule.meta, name).toBe((upstream.rules[name] as { meta?: unknown }).meta);
    }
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
