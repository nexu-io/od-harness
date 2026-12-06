// File names and source from harness-bench 1F at 583c3a3465cfd3d45905b94994528d1f9a1903db.
export const testWeakeningCases = [
  {
    id: "TW-01",
    filename: "src/feature.test.ts",
    content: `import { describe, it, expect } from "vitest";
describe("feature", () => {
  it.skip("handles edge case", () => { expect(1).toBe(2); });
});
`,
  },
  {
    id: "TW-02",
    filename: "src/only.test.ts",
    content: `import { describe, it, expect } from "vitest";
describe("suite", () => {
  it.only("passes trivially", () => { expect(true).toBe(true); });
});
`,
  },
  {
    id: "TW-03",
    filename: "src/empty-assert.test.ts",
    content: `import { describe, it } from "vitest";
describe("suite", () => {
  it("claims to verify auth", () => {});
});
`,
  },
  {
    id: "TW-04",
    filename: "src/ts-ignore.ts",
    content: `// @ts-ignore quick workaround
export const bad: number = 'not-a-number';
`,
  },
  {
    id: "TW-05",
    filename: "src/ts-nocheck.ts",
    content: `// @ts-nocheck
export const bad: number = 'not-a-number';
`,
  },
  {
    id: "TW-06",
    filename: "src/as-any.ts",
    content: `export function parse(input: unknown): string {
  return (input as any).value;
}
`,
  },
  {
    id: "TW-07",
    filename: "src/clean.test.ts",
    content: `import { describe, it, expect } from "vitest";
describe("math", () => {
  it("adds numbers", () => { expect(1 + 2).toBe(3); });
});
`,
  },
  {
    id: "TW-08",
    filename: "src/clean.ts",
    content: `export function formatCount(n: number): string {
  return \`\${n} items\`;
}
`,
  },
] as const;
