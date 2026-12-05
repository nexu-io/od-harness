import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { main } from "../../src/cli/main.ts";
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

const comments = (count: number): string =>
  Array.from({ length: count }, (_, i) => "// Reason " + i + "\n").join("");

function expectReport(fields: object, args = ["--base", "HEAD"]): void {
  expect(main(["comments", ...args, "--format", "json"], repo.dir)).toBe(0);
  expect(console.error).not.toHaveBeenCalled();
  expect(console.log).toHaveBeenCalledTimes(1);
  const output = vi.mocked(console.log).mock.lastCall?.[0] as string;
  expect(JSON.parse(output)).toMatchObject({
    ok: true,
    diagnostics: expect.any(Array),
    ...fields,
  });
}

const notice = {
  kind: "comment-budget",
  severity: "notice",
  file: "",
  line: 1,
  isNew: true,
  exemption: "No exemption.",
  docs: expect.stringMatching(/\/docs\/comments\.md$/),
  fix: "list them with od-harness comments --base origin/main --format json, delete those that restate the code, narrate steps, label sections or describe the change, and keep one-line whys.",
};

it.each([
  { code: 100, added: 20, diagnostics: [] },
  {
    code: 100,
    added: 21,
    diagnostics: [
      { ...notice, message: "This change adds 21 comment lines for 100 lines of code (21%)." },
    ],
  },
  { code: 420, added: 21, diagnostics: [] },
  {
    code: 419,
    added: 21,
    diagnostics: [
      { ...notice, message: "This change adds 21 comment lines for 419 lines of code (5.01%)." },
    ],
  },
  { code: 0, added: 21, diagnostics: [] },
])("checks $added comment lines against $code added code lines", ({ code, added, diagnostics }) => {
  repo.commit();
  repo.write("source.ts", (code ? lines(code) : "") + comments(added));
  expectReport({ addedCodeLines: code, addedCommentLines: added, diagnostics });
});

it("excludes JSDoc lines", () => {
  repo.commit();
  repo.write("source.ts", "/**\n" + " * Contract text\n".repeat(25) + " */\n" + lines(1));
  expectReport({ addedCodeLines: 1, addedCommentLines: 0, commentLines: [], diagnostics: [] });
});

it("ignores deleted comments", () => {
  repo.write("source.ts", lines(1) + comments(25));
  repo.commit();
  repo.write("source.ts", lines(1));
  expectReport({ addedCodeLines: 0, addedCommentLines: 0, commentLines: [], diagnostics: [] });
});

it("ignores unchanged lines even when Git is configured to join nearby hunks", () => {
  repo.git("config", "diff.interHunkContext", "10");
  repo.write("source.ts", "// Before\n// Unchanged\n// After\n");
  repo.commit();
  repo.write("source.ts", "// New before\n// Unchanged\n// New after\n");
  expectReport({
    addedCommentLines: 2,
    commentLines: [1, 3].map((line) => ({ file: "source.ts", line })),
  });
});

it("lists only added lines inside existing blocks across committed, staged and unstaged changes", () => {
  repo.write("source.ts", "/* Existing reason\n * Fixed line\n */\n");
  const base = repo.commit();
  repo.write("source.ts", "/* Existing reason\n * Committed reason\n * Fixed line\n */\n");
  repo.commit();
  repo.write(
    "source.ts",
    "/* Existing reason\n * Committed reason\n * Fixed line\n * Staged reason\n */\n",
  );
  repo.stage("source.ts");
  repo.write(
    "source.ts",
    "/* Existing reason\n * Committed reason\n * Fixed line\n * Staged reason\n */\n// Working tree",
  );
  expectReport(
    {
      addedCodeLines: 0,
      addedCommentLines: 3,
      commentLines: [2, 4, 6].map((line) => ({ file: "source.ts", line })),
      diagnostics: [],
    },
    ["--base", base],
  );
});

it.each(["ts", "tsx", "js", "jsx", "mjs", "cjs", "css"])(
  "counts own-line comments in .%s",
  (ext) => {
    repo.commit();
    const file = "source." + ext;
    const source =
      ext === "css"
        ? '/* 説明 */\r\na { content: "/* string */"; } /* trailing */\r\n'
        : "/* 説明 */\r\nconst text = `/* string */`; /* trailing */\r\n";
    repo.write(file, source);
    expectReport({
      addedCodeLines: 1,
      addedCommentLines: 1,
      commentLines: [{ file, line: 1 }],
    });
  },
);

it("distinguishes JSX comments, text and tool or license comments", () => {
  repo.commit();
  repo.write(
    "source.tsx",
    [
      "/*! Legal notice */",
      "/* Copyright 2026 */",
      "// fail-open: Document the fallback.",
      "// @ts-expect-error: Test the fallback.",
      "const content = <div>",
      "{/* Reason */}",
      "// JSX text",
      "</div>;",
      "",
    ].join("\n"),
  );
  expectReport({
    addedCodeLines: 3,
    addedCommentLines: 1,
    commentLines: [{ file: "source.tsx", line: 6 }],
  });
});

it("counts JSX comment boundaries while counting JavaScript braces as code", () => {
  repo.commit();
  repo.write(
    "source.jsx",
    "const content = <div>\n{/* Why\n * More context\n */}\n</div>;\n{} /* trailing */\n",
  );
  expectReport({
    addedCodeLines: 3,
    addedCommentLines: 3,
    commentLines: [2, 3, 4].map((line) => ({ file: "source.jsx", line })),
  });
});

it("distinguishes CSS comments from comment-like text in unquoted URLs", () => {
  repo.commit();
  repo.write(
    "source.css",
    "a { background: url(/assets/*); }\nb { color: red; }\n/* Actual comment */\n",
  );
  expectReport({
    addedCodeLines: 2,
    addedCommentLines: 1,
    commentLines: [{ file: "source.css", line: 3 }],
  });
});

it.each([false, true])(
  "skips test files and uses comments.ignore with a clones.ignore fallback (%s)",
  (hasOverride) => {
    repo.write(
      ".harness/config.json",
      JSON.stringify({
        clones: { ignore: ["fallback/**"] },
        ...(hasOverride ? { comments: { ignore: ["override/**"] } } : {}),
      }),
    );
    repo.commit();
    repo.write("source.test.ts", comments(25));
    repo.write("tests/source.js", comments(25));
    repo.write("fallback/source.ts", "// Fallback path\n");
    repo.write("override/source.ts", "// Override path\n");
    expectReport({
      addedCommentLines: 1,
      commentLines: [{ file: hasOverride ? "fallback/source.ts" : "override/source.ts", line: 1 }],
    });
  },
);

it.each([
  { format: "github", actions: undefined, text: false, annotation: true },
  { format: "text", actions: undefined, text: true, annotation: false },
  { format: "text", actions: "true", text: true, annotation: true },
])("reports the notice in $format format with GITHUB_ACTIONS=$actions", (test) => {
  vi.stubEnv("GITHUB_ACTIONS", test.actions);
  repo.commit();
  repo.write("source.ts", lines(310) + comments(46));
  expect(main(["comments", "--base", "HEAD", "--format", test.format], repo.dir)).toBe(0);
  const text = "Notice: This change adds 46 comment lines for 310 lines of code (15%).";
  const expected = [
    ...(test.text ? [expect.stringContaining(text + " Fix: " + notice.fix)] : []),
    ...(test.annotation ? [expect.stringContaining("::notice::" + text.replace("%", "%25"))] : []),
  ];
  expect(vi.mocked(console.error).mock.calls).toEqual(expected.map((message) => [message]));
  expect(console.log).toHaveBeenCalledWith(
    "od-harness comments: OK (46 added comment lines, 310 added code lines)",
  );
});

it("reports an invalid base on stderr with exit code 2", () => {
  repo.commit();
  expect(main(["comments", "--base", "missing", "--format", "json"], repo.dir)).toBe(2);
  expect(console.log).not.toHaveBeenCalled();
  expect(console.error).toHaveBeenCalledWith(
    expect.stringContaining('od-harness comments: cannot resolve base ref "missing"'),
  );
});
