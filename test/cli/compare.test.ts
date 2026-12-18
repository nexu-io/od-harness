import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { main } from "../../src/cli/main.ts";
import { createRepo, lines, type TempRepo } from "./repo.ts";

const require = createRequire(import.meta.url);
const OXLINT = path.join(path.dirname(require.resolve("oxlint/package.json")), "bin/oxlint");

let repo: TempRepo;
let base: string;
beforeEach(() => {
  repo = createRepo();
  repo.write("a.ts", lines(20));
  repo.write("b.ts", "export const b = 1;");
  base = repo.commit();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  repo.cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function hit(filename = "a.ts", line = 1, code = "od(no-raw-fetch)") {
  return { filename, code, message: "violation", labels: [{ span: { line } }] };
}

function compare(before: unknown[], after: unknown[], ...args: string[]) {
  repo.write("base.json", JSON.stringify({ diagnostics: before }));
  repo.write("head.json", JSON.stringify({ diagnostics: after }));
  return main(
    [
      "compare",
      "--base",
      "main",
      "--base-report",
      "base.json",
      "--head-report",
      "head.json",
      ...args,
    ],
    repo.dir,
  );
}

function report() {
  return JSON.parse(vi.mocked(console.log).mock.lastCall?.[0] as string);
}

it("accepts identical reports when the CI branch tip equals HEAD", () => {
  vi.stubEnv("CI", "true");
  vi.stubEnv("GITHUB_EVENT_NAME", "workflow_dispatch");
  expect(compare([hit()], [hit()])).toBe(0);
  expect(report()).toMatchObject({
    base,
    head: base,
    incremental: { blocked: false, growth: [] },
  });
});

it.each(["HEAD", "HEAD~0", "@"])(
  "rejects the CI placeholder %s even for identical reports",
  (ref) => {
    vi.stubEnv("CI", "true");
    vi.stubEnv("HARNESS_BASE_REF", ref === "HEAD" ? undefined : "HEAD");
    expect(compare([hit()], [hit()], "--base", ref)).toBe(2);
    expect(console.log).not.toHaveBeenCalled();
  },
);

it("passes a same-rule replacement and inherited debt in a touched file", () => {
  repo.git("checkout", "-qb", "topic");
  repo.write("a.ts", lines(21));
  repo.commit();
  expect(compare([hit(), hit("a.ts", 4)], [hit("a.ts", 21), hit("a.ts", 4)])).toBe(0);
  expect(report().incremental).toEqual({ blocked: false, growth: [] });
});

it("blocks transfer to another existing file even with a transferred allowance", () => {
  repo.git("checkout", "-qb", "topic");
  repo.write("oxlint-suppressions.json", '{"b.ts":{"od/no-raw-fetch":{"count":1}}}');
  repo.commit();
  expect(compare([hit()], [hit("b.ts")])).toBe(1);
  expect(report().incremental.growth).toEqual([
    { file: "b.ts", rule: "od/no-raw-fetch", before: 0, after: 1, added: 1 },
  ]);
});

it("counts only positive deltas and keeps rules distinct", () => {
  expect(
    compare(
      [hit(), hit(), hit("a.ts", 4, "no-debugger")],
      [hit(), hit(), hit("./a.ts", 3, "od/no-raw-fetch")],
    ),
  ).toBe(1);
  expect(report().incremental.growth).toEqual([
    { file: "a.ts", rule: "od/no-raw-fetch", before: 2, after: 3, added: 1 },
  ]);
});

it("follows committed Git renames from the fork point, ignoring staged moves", () => {
  repo.git("branch", "topic");
  repo.move("a.ts", "upstream.ts");
  repo.commit();
  repo.git("checkout", "-q", "topic");
  repo.move("a.ts", "new name.ts");
  const head = repo.commit();
  repo.move("new name.ts", "later.ts");
  expect(compare([hit()], [hit("new name.ts")])).toBe(0);
  expect(report()).toMatchObject({ base, head });
  expect(compare([hit()], [hit("new name.ts"), hit("new name.ts", 2)])).toBe(1);
  expect(report().incremental.growth[0]).toMatchObject({
    before: 1,
    after: 2,
    added: 1,
  });
});

it("does not give a copy the original allowance", () => {
  repo.git("checkout", "-qb", "topic");
  repo.write("copy.ts", lines(20));
  repo.commit();
  expect(compare([hit()], [hit("copy.ts")])).toBe(1);
});

it("distinguishes file-level parse errors from unused directives", () => {
  const row = { filename: "a.ts", message: "parse error" };
  expect(compare([row], [{ ...row, message: "Unused eslint-disable directive" }])).toBe(1);
});

it.each([{ other: [] }, { other: ["ratchet"] }])(
  "shadows verify failures and retains non-lint gates $other",
  ({ other }) => {
    const failedChecks = ["lint", ...other];
    const checks = failedChecks.map((id) => ({
      id,
      status: "failed",
      diagnostics: [{ kind: id, file: "a.ts" }],
    }));
    repo.write("verify.json", JSON.stringify({ base, checks, exitCode: 1 }));
    expect(compare([hit()], [hit()], "--side-by-side", "verify.json")).toBe(0);
    expect(report()).toMatchObject({
      verify: { blocked: true, failedChecks },
      incremental: { blocked: false, growth: [] },
      withIncrementalLint: { blocked: other.length > 0, failedChecks: other },
    });
  },
);

it("does not enforce growth in shadow mode", () => {
  repo.write(
    "verify.json",
    JSON.stringify({
      base,
      checks: [{ id: "lint", status: "passed", diagnostics: [] }],
      exitCode: 0,
    }),
  );
  expect(compare([], [hit()], "--side-by-side", "verify.json")).toBe(0);
  expect(report().withIncrementalLint).toEqual({
    blocked: true,
    failedChecks: ["lint"],
  });
});

it.each([
  null,
  {},
  { ...hit(), filename: "../a.ts" },
  { ...hit(), code: 3 },
  { message: "invalid config", filename: "" },
])("rejects invalid diagnostics %j", (row) => {
  expect(compare([row], [])).toBe(2);
  expect(console.log).not.toHaveBeenCalled();
});

it("rejects missing inputs, malformed JSON, unavailable refs and mismatched verify bases", () => {
  expect(main(["compare"], repo.dir)).toBe(2);
  repo.write("verify.json", JSON.stringify({ base: "wrong", checks: [], exitCode: 0 }));
  expect(compare([], [], "--side-by-side", "verify.json")).toBe(2);
  repo.write("verify.json", "{");
  expect(compare([], [], "--side-by-side", "verify.json")).toBe(2);
  expect(compare([], [], "--base", "missing")).toBe(2);
  expect(console.log).not.toHaveBeenCalled();
});

it("rejects non-Oxlint input even if verify found no diagnostics", () => {
  repo.write("v.json", JSON.stringify({ base, checks: [], diagnostics: [], exitCode: 0 }));
  expect(
    main(
      ["compare", "--base", "HEAD", "--base-report", "v.json", "--head-report", "v.json"],
      repo.dir,
    ),
  ).toBe(2);
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining("Oxlint JSON"));
});

it("rejects failed or inconsistent verify reports in shadow mode", () => {
  for (const status of ["error", "failed"]) {
    repo.write(
      "v.json",
      JSON.stringify({
        base,
        checks: [{ id: "lint", status, diagnostics: [] }],
        exitCode: 0,
      }),
    );
    expect(compare([], [], "--side-by-side", "v.json")).toBe(2);
  }
  expect(console.log).not.toHaveBeenCalled();
});

it("does not credit a renamed file's counts to a stale copy of its old path", () => {
  repo.git("checkout", "-qb", "topic");
  repo.move("a.ts", "moved.ts");
  repo.commit();
  expect(compare([hit(), hit()], [hit("moved.ts"), hit("moved.ts")])).toBe(0);
  expect(compare([hit(), hit()], [hit("moved.ts"), hit("moved.ts"), hit(), hit()])).toBe(1);
  expect(report().incremental.growth).toEqual([
    { file: "a.ts", rule: "od/no-raw-fetch", before: 0, after: 2, added: 2 },
  ]);
});

it("follows edited renames past diff.renameLimit", () => {
  repo.write("c.ts", lines(30));
  repo.commit();
  repo.git("checkout", "-qb", "topic");
  repo.git("config", "diff.renameLimit", "1");
  repo.move("a.ts", "a2.ts");
  repo.move("c.ts", "c2.ts");
  repo.write("a2.ts", `${lines(20)}\n// edited`);
  repo.write("c2.ts", `${lines(30)}\n// edited`);
  repo.commit();
  expect(compare([hit(), hit("c.ts")], [hit("a2.ts"), hit("c2.ts")])).toBe(0);
});

it("lists growth sorted by file and rule", () => {
  expect(
    compare([], [hit("b.ts", 1, "no-debugger"), hit("b.ts"), hit("a.ts", 1, "no-debugger"), hit()]),
  ).toBe(1);
  expect(
    report().incremental.growth.map(({ file, rule }: { file: string; rule: string }) => [
      file,
      rule,
    ]),
  ).toEqual([
    ["a.ts", "no-debugger"],
    ["a.ts", "od/no-raw-fetch"],
    ["b.ts", "no-debugger"],
    ["b.ts", "od/no-raw-fetch"],
  ]);
});

it.each([
  { ok: true, diagnostics: [], summary: "1 files checked" },
  { diagnostics: [], number_of_files: -1 },
  { diagnostics: [], number_of_rules: "3" },
])("rejects reports that are not Oxlint JSON %j", (input) => {
  repo.write("r.json", JSON.stringify(input));
  expect(
    main(
      ["compare", "--base", "main", "--base-report", "r.json", "--head-report", "r.json"],
      repo.dir,
    ),
  ).toBe(2);
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining("Oxlint JSON"));
  expect(console.log).not.toHaveBeenCalled();
});

it("accepts Oxlint's own report metadata", () => {
  repo.write(
    "r.json",
    JSON.stringify({
      diagnostics: [],
      number_of_files: 2,
      number_of_rules: 90,
      threads_count: 4,
    }),
  );
  expect(
    main(
      ["compare", "--base", "main", "--base-report", "r.json", "--head-report", "r.json"],
      repo.dir,
    ),
  ).toBe(0);
});

it("compares real Oxlint reports from a scan with nested configurations", () => {
  repo.write(".oxlintrc.json", "{}");
  repo.write("sub/.oxlintrc.json", "{}");
  repo.write("sub/c.ts", "export const c = 1;");
  const commit = repo.commit();
  // Oxlint exits 1 with findings under --deny-warnings; keep its stdout either way.
  const scan = (file: string) => {
    let out: string;
    try {
      out = execFileSync(OXLINT, ["--deny-warnings", "--format", "json"], {
        cwd: repo.dir,
        encoding: "utf8",
      });
    } catch (error) {
      out = (error as { stdout: string }).stdout;
    }
    expect(JSON.parse(out)).toMatchObject({ number_of_rules: null });
    repo.write(file, out);
  };
  scan("base.json");
  repo.git("checkout", "-qb", "topic");
  repo.write("b.ts", "export const b = 2;");
  repo.commit();
  scan("head.json");
  const run = (...args: string[]) =>
    main(
      [
        "compare",
        "--base",
        "main",
        "--base-report",
        "base.json",
        "--head-report",
        "head.json",
      ].concat(args),
      repo.dir,
    );
  expect(run()).toBe(0);
  repo.write("b.ts", "debugger;");
  repo.commit();
  scan("head.json");
  expect(run()).toBe(1);
  expect(report().incremental.growth).toEqual([
    { file: "b.ts", rule: "eslint/no-debugger", before: 0, after: 1, added: 1 },
  ]);
  repo.write(
    "verify.json",
    JSON.stringify({
      base: commit,
      checks: [{ id: "lint", status: "passed", diagnostics: [] }],
      exitCode: 0,
    }),
  );
  expect(run("--side-by-side", "verify.json")).toBe(0);
  expect(report().incremental.blocked).toBe(true);
});
