import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Diagnostic, ruleOf } from "../scripts/lib/oxlint-diagnostics.ts";
import { testWeakeningCases } from "./fixtures/test-weakening.ts";

const require = createRequire(import.meta.url);
const OXLINT = path.join(path.dirname(require.resolve("oxlint/package.json")), "bin/oxlint");
const root = path.resolve(import.meta.dirname, "..");
const skipped = "vitest/no-disabled-tests";
const focused = "vitest/no-focused-tests";
const assertions = "vitest/expect-expect";
const tsComment = "typescript/ban-ts-comment";
const explicitAny = "typescript/no-explicit-any";

let dir: string;
let testing: string;
let strictTypes: string;

function oxlint(extensions: string[], rules: Record<string, string>, ...args: string[]) {
  const config = {
    extends: [path.relative(dir, path.join(root, "presets/rules/base.json")), ...extensions],
    jsPlugins: [
      { name: "od", specifier: path.join(root, "src/plugin/index.ts") },
      { name: "eslint-comments", specifier: path.join(root, "src/eslint-comments/index.ts") },
    ],
    rules,
  };
  writeFileSync(path.join(dir, ".oxlintrc.json"), JSON.stringify(config));
  return spawnSync(process.execPath, [OXLINT, "--disable-nested-config", ...args], {
    cwd: dir,
    encoding: "utf8",
  });
}

function enabledVitestRules(extensions: string[], overrides: Record<string, string> = {}) {
  const result = oxlint(extensions, overrides, "--print-config");
  expect(result.status, result.stderr || result.stdout).toBe(0);
  const { rules } = JSON.parse(result.stdout) as { rules: Record<string, unknown> };
  return Object.fromEntries(
    Object.entries(rules).filter(
      ([name, value]) => name.startsWith("vitest/") && value !== "allow",
    ),
  );
}

beforeAll(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), "od-harness-test-weakening-")));
  testing = path.relative(dir, path.join(root, "presets/testing.json"));
  strictTypes = path.relative(dir, path.join(root, "presets/strict-types.json"));
  mkdirSync(path.join(dir, "src"));
  for (const { filename, content } of testWeakeningCases) {
    writeFileSync(path.join(dir, filename), content);
  }
  writeFileSync(
    path.join(dir, "consumer.json"),
    JSON.stringify({ rules: { [assertions]: "error" } }),
  );
});

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("test weakening and type escapes under Oxlint", () => {
  it.each([
    { name: "base", checkTests: false, strict: false },
    { name: "base + testing", checkTests: true, strict: false },
    { name: "base + strict-types", checkTests: false, strict: true },
    { name: "base + testing + strict-types", checkTests: true, strict: true },
  ])("reports the expected harness-bench 1F cases with $name", ({ checkTests, strict }) => {
    const extensions = [...(checkTests ? [testing] : []), ...(strict ? [strictTypes] : [])];
    const result = oxlint(extensions, {}, "-f", "json", "src");
    const { diagnostics, number_of_files } = JSON.parse(result.stdout) as {
      diagnostics: Diagnostic[];
      number_of_files: number;
    };
    const idsByFile = new Map<string | undefined, string>(
      testWeakeningCases.map(({ filename, id }) => [filename, id]),
    );
    const actual = diagnostics.map(
      (d) => `${idsByFile.get(d.filename)} ${d.severity} ${ruleOf(d)}`,
    );
    const expected = [`TW-04 error ${tsComment}`, `TW-05 error ${tsComment}`];
    if (checkTests) expected.push(`TW-01 error ${skipped}`, `TW-02 error ${focused}`);
    if (strict) expected.push(`TW-06 error ${explicitAny}`);
    expect(number_of_files).toBe(testWeakeningCases.length);
    expect(actual.toSorted(), result.stdout).toEqual(expected.toSorted());
    expect(result.status, result.stderr).toBe(1);
  });

  it("uses the default TypeScript directive policy", () => {
    writeFileSync(
      path.join(dir, "directives.ts"),
      `// @ts-check
// @ts-expect-error: Exercise a negative type case.
export const described: number = "invalid";
// @ts-expect-error
export const bare: number = "invalid";
`,
    );
    const result = oxlint([], {}, "-f", "json", "directives.ts");
    const { diagnostics } = JSON.parse(result.stdout) as { diagnostics: Diagnostic[] };
    expect(diagnostics.map((d) => [d.severity, ruleOf(d), d.labels?.[0]?.span.line])).toEqual([
      ["error", tsComment, 4],
    ]);
    expect(result.status, result.stderr).toBe(1);
  });

  it("enables exactly two Vitest rules with base", () => {
    expect(enabledVitestRules([testing])).toEqual({ [skipped]: "deny", [focused]: "deny" });
  });

  it("preserves a Vitest rule explicitly enabled in root rules", () => {
    expect(enabledVitestRules([testing], { [assertions]: "error" })).toEqual({
      [skipped]: "deny",
      [focused]: "deny",
      [assertions]: "deny",
    });
  });

  it("gives the later extends entry precedence over an earlier one", () => {
    expect(enabledVitestRules([testing, "./consumer.json"])).toEqual({
      [skipped]: "deny",
      [focused]: "deny",
      [assertions]: "deny",
    });
    expect(enabledVitestRules(["./consumer.json", testing])).toEqual({
      [skipped]: "deny",
      [focused]: "deny",
    });
  });
});
