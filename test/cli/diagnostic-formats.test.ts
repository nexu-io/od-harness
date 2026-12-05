import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { main } from "../../src/cli/main.ts";
import { type DiagnosticReport, reportDiagnostic } from "../../src/cli/report.ts";
import { createRepo, lines, type TempRepo } from "./repo.ts";

let repo: TempRepo;
beforeEach(() => {
  repo = createRepo();
  vi.stubEnv("GITHUB_ACTIONS", undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  repo.cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const source = `export function score(input: number[]): number {
  let total = 0;
  for (const value of input) {
    if (value > 10) {
      total += value * 2;
    } else if (value < 0) {
      total -= Math.abs(value) + 1;
    } else {
      total += value;
    }
  }
  const scaled = total * 3 + input.length;
  const shifted = scaled - Math.floor(scaled / 7);
  return shifted > 100 ? shifted - 100 : shifted;
}
`;

const suppressions = (count: number): string =>
  JSON.stringify({ "src/a.ts": { "od/no-raw-storage": { count } } }, null, 2);

const cases = [
  {
    command: ["lint-scope"],
    setup: () => repo.write("src/.oxlintrc.json", "{}\n"),
    file: "src/.oxlintrc.json",
    line: 1,
    kind: "alternate-config",
    text: '"src/.oxlintrc.json": Violation:',
  },
  {
    command: ["size"],
    setup: () => repo.write("packages/app/big.ts", lines(801)),
    directory: "packages/app",
    file: "packages/app/big.ts",
    line: 801,
    kind: "size-limit",
    text: "big.ts: 801 lines, over the 800-line budget",
    summary: "1 files checked",
  },
  {
    command: ["ratchet", "--base", "HEAD"],
    setup: () => {
      repo.write("src/a.ts", "export const a = 1;\n");
      repo.write("oxlint-suppressions.json", suppressions(1));
      repo.commit("base");
      repo.write("oxlint-suppressions.json", suppressions(2));
    },
    file: "oxlint-suppressions.json",
    line: 4,
    kind: "suppression-growth",
    text: "od/no-raw-storage grew from 1 to 2",
  },
  {
    command: ["clones", "--base", "HEAD"],
    setup: () => {
      repo.write("src/original.ts", source);
      repo.commit("base");
      repo.write("src/copy.ts", `// copied\n${source.replace("score", "scoreAgain")}`);
    },
    file: "src/copy.ts",
    line: 2,
    kind: "duplicate-fragment",
    text: "A new duplicated fragment",
    summary: expect.stringMatching(/^2 files, 1 clones, 1 new against HEAD /),
  },
  {
    command: ["unused", "--base", "HEAD"],
    setup: () => {
      repo.write("package.json", '{"name":"fixture","private":true,"main":"src/main.ts"}');
      repo.write("src/main.ts", 'import { used } from "./lib.ts";\nconsole.log(used);\n');
      repo.write("src/lib.ts", "export const used = 1;\n");
      repo.commit("base");
      repo.write("src/lib.ts", "export const used = 1;\nexport const unused = 2;\n");
    },
    file: "src/lib.ts",
    line: 2,
    kind: "unused-export",
    text: "src/lib.ts:2 unused",
    summary: expect.stringMatching(/^1 findings, 1 new against HEAD /),
  },
  {
    command: ["agents", "docs"],
    setup: () => repo.write("AGENTS.md", "# Instructions\n\n[Missing](missing.md)\n"),
    file: "AGENTS.md",
    line: 3,
    kind: "link",
    text: "AGENTS.md:3: missing.md:",
    legacy: { target: "missing.md" },
    summary: "1 files checked",
  },
  {
    command: ["agents", "size"],
    setup: () => repo.write("AGENTS.md", "x".repeat(12_289)),
    file: "AGENTS.md",
    line: 1,
    kind: "root",
    text: "Expanded root instructions is 12289 B (limit 12288 B).",
    legacy: { target: "AGENTS.md", bytes: 12_289, limit: 12_288 },
    summary: "1 files checked",
  },
];

it.each(cases)("reports $kind in all three formats", (test) => {
  test.setup();
  const cwd = path.join(repo.dir, test.directory ?? ".");
  const log = vi.mocked(console.log);
  const error = vi.mocked(console.error);
  const annotation = expect.stringContaining(
    `::error file=${test.file},line=${test.line}::Violation:`,
  );

  expect(main([...test.command, "--format", "text"], cwd)).toBe(1);
  expect(error).toHaveBeenCalledWith(expect.stringContaining(test.text));
  expect(error).not.toHaveBeenCalledWith(expect.stringMatching(/^::error /));
  error.mockClear();
  log.mockClear();

  expect(main([...test.command, "--format=github"], cwd)).toBe(1);
  expect(error.mock.calls).toEqual([[annotation], [expect.stringMatching(/: FAILED$/)]]);
  expect(log).not.toHaveBeenCalled();
  error.mockClear();

  vi.stubEnv("GITHUB_ACTIONS", "true");
  expect(main([...test.command, "--format", "json"], cwd)).toBe(1);
  expect(log).toHaveBeenCalledTimes(1);
  expect(error).not.toHaveBeenCalled();
  const report = JSON.parse(log.mock.lastCall?.[0] ?? "") as DiagnosticReport;
  expect(report.summary).toEqual(test.summary);
  expect(report).toMatchObject({
    ok: false,
    diagnostics: [
      {
        file: test.file,
        line: test.line,
        kind: test.kind,
        message: expect.any(String),
        fix: expect.any(String),
        docs: expect.stringContaining("docs/"),
      },
    ],
  });

  expect(main(test.command, cwd)).toBe(1);
  expect(error).toHaveBeenCalledWith(expect.stringContaining(test.text));
  expect(error).toHaveBeenCalledWith(annotation);

  if (test.legacy) {
    expect(main([...test.command, "--json"], cwd)).toBe(1);
    expect(JSON.parse(log.mock.lastCall?.[0] ?? "")).toEqual([
      expect.objectContaining({
        ...test.legacy,
        file: test.file,
        line: test.line,
        kind: test.kind,
      }),
    ]);
  }
});

it("reports a success as an empty diagnostic list and rejects an invalid format before writing", () => {
  expect(main(["size", "--format", "json"], repo.dir)).toBe(0);
  expect(JSON.parse(vi.mocked(console.log).mock.lastCall?.[0] ?? "")).toMatchObject({
    ok: true,
    diagnostics: [],
  });
  expect(main(["size", "--init", "--format", "xml"], repo.dir)).toBe(2);
  expect(main(["size", "--init", "--format", "json"], repo.dir)).toBe(0);
});

it("keeps the lint-scope summary on success", () => {
  expect(main(["lint-scope", "--format", "json"], repo.dir)).toBe(0);
  expect(JSON.parse(vi.mocked(console.log).mock.lastCall?.[0] ?? "")).toEqual({
    ok: true,
    diagnostics: [],
    summary: "no alternate lint configs or ignored tracked files",
  });
});

it.each(
  ["docs", "size"].flatMap((sub) =>
    ["text", "json", "github", "xml"].map((format) => ({ sub, format })),
  ),
)("rejects agents $sub --json with --format $format", ({ sub, format }) => {
  expect(main(["agents", sub, "--json", "--format", format], repo.dir)).toBe(2);
  expect(console.log).not.toHaveBeenCalled();
  expect(console.error).toHaveBeenCalledWith(
    expect.stringMatching(
      /^od-harness: use either --json or --format \(--json prints the legacy findings array\)/,
    ),
  );
});

it("describes the legacy findings array in help", () => {
  expect(main(["--help"], repo.dir)).toBe(0);
  expect(console.log).toHaveBeenCalledWith(
    expect.stringMatching(
      /--json +Print the legacy findings array for agents docs or agents size\./,
    ),
  );
});

it.each([
  { cwd: ".", suppressionsPath: "./packages/app/oxlint-suppressions.json" },
  { cwd: "packages/app", suppressionsPath: "./oxlint-suppressions.json" },
])("normalizes the suppressions path when run from $cwd", ({ cwd, suppressionsPath }) => {
  const file = "packages/app/oxlint-suppressions.json";
  repo.write(file, suppressions(1));
  repo.commit("base");
  const args = ["ratchet", "--base", "HEAD", "--suppressions", suppressionsPath];
  const directory = path.join(repo.dir, cwd);

  expect(main([...args, "--format", "json"], directory)).toBe(1);
  expect(JSON.parse(vi.mocked(console.log).mock.lastCall?.[0] ?? "")).toMatchObject({
    diagnostics: [{ file, kind: "stale-suppressions" }],
  });

  expect(main([...args, "--format", "github"], directory)).toBe(1);
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining(`::error file=${file},`));
});

it("reports a skipped ratchet in JSON and GitHub formats", () => {
  repo.commit("base");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const args = ["ratchet", "--merge-base", "origin/main"];
  const note = "skipped: cannot resolve origin/main (fetch it to enable the check).";

  expect(main([...args, "--format", "json"], repo.dir)).toBe(0);
  expect(vi.mocked(console.log).mock.calls).toEqual([
    [JSON.stringify({ ok: true, diagnostics: [], notes: [note] })],
  ]);
  expect(warn).not.toHaveBeenCalled();
  expect(console.error).not.toHaveBeenCalled();
  vi.mocked(console.log).mockClear();

  expect(main([...args, "--format", "github"], repo.dir)).toBe(0);
  expect(warn.mock.calls).toEqual([[`od-harness ratchet: ${note}`]]);
  expect(console.log).not.toHaveBeenCalled();
  expect(console.error).not.toHaveBeenCalled();
});

it("escapes annotation properties and message data", () => {
  vi.stubEnv("GITHUB_ACTIONS", "true");
  reportDiagnostic({
    file: "src/a%:,\r\nb.ts",
    kind: "example",
    message: "Use 100%:\r\nnew, value",
    fix: "Update the value.",
    exemption: "Use a fixture.",
    docs: "https://example.invalid/guide",
  });
  expect(vi.mocked(console.error).mock.calls).toEqual([
    [
      '"src/a%:,\\r\\nb.ts": Violation: Use 100%:\r\nnew, value Fix: Update the value. Exemption: Use a fixture. Docs: https://example.invalid/guide',
    ],
    [
      "::error file=src/a%25%3A%2C%0D%0Ab.ts,line=1::Violation: Use 100%25:%0D%0Anew, value Fix: Update the value. Exemption: Use a fixture. Docs: https://example.invalid/guide",
    ],
  ]);
});

it.each([0, -2, 2.5, NaN, Infinity])("reports an invalid annotation line %s as 1", (line) => {
  reportDiagnostic(
    { file: "src/a.ts", line, kind: "example", message: "Invalid line." },
    { format: "github" },
  );
  expect(vi.mocked(console.error).mock.calls).toEqual([
    ["::error file=src/a.ts,line=1::Violation: Invalid line."],
  ]);
});

it("renders diagnostics without JSON metadata or empty guidance", () => {
  vi.stubEnv("GITHUB_ACTIONS", "true");
  reportDiagnostic({
    file: "src/a.ts",
    line: 7,
    kind: "example",
    rule: "od/example",
    message: "Missing value.",
    fix: "",
    exemption: "",
    docs: "",
  });
  expect(vi.mocked(console.error).mock.calls).toEqual([
    ['"src/a.ts": Violation: Missing value.'],
    ["::error file=src/a.ts,line=7::Violation: Missing value."],
  ]);
});
