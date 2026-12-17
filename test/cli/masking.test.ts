import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import { differences, maskingReport } from "../../src/masking/report.ts";
import { scan } from "../../src/masking/scan.ts";
import { childEnv } from "../../src/cli/child-env.ts";
import { repo } from "./repo-fixture.ts";
import { cli, config, run } from "./verify-fixture.ts";

function compare(before: string, after: string, file = "suite.test.ts") {
  return differences(scan(file, before), scan(file, after));
}

it("matches nested declarations, ignores strings and distinguishes adjacent reasons", () => {
  const findings = compare(
    "",
    `
   const text = 'test.skip("not a call")'
   describe("suite",()=>{
    // reason: unavailable here
    it.skipIf(windows).each([1])("case",()=>{})
    test.todo("case")
    it.skip("case",()=>{})
   })`,
  );
  expect(
    compare('test("a",()=>test.skip(!a,"x"))', 'test("a",()=>test.skip(!b,"x"))')[0]?.detail,
  ).toContain("condition changed");
  expect(findings.map((f) => [f.kind, f.reason])).toEqual([
    ["skipIf", true],
    ["todo", false],
    ["skip", false],
  ]);
  expect(compare('it.skipIf(x)("a", f)', 'it.skipIf(x||y)("a", f)')[0]?.detail).toContain(
    "condition changed",
  );
  expect(
    compare('describe("a",()=>it.skip("t",f))', 'describe("b",()=>it.skip("t",f))'),
  ).toHaveLength(1);
});

it("compares duplicate titles as a multiset and preserves suite splits", () => {
  const a = 'test.skip("a",f); test.skip("a",f);';
  expect(compare(a, a + 'test.skip("a",f)')).toHaveLength(1);
  expect(compare(a, 'test.skip("a",f)')).toEqual([]);
  const single = 'it.skipIf(win)("a", f)';
  expect(differences(scan("a.test.ts", single), scan("b.test.ts", single))).toEqual([]);
  expect(differences(scan("a.test.ts", single), scan("sub/b.test.ts", single))).toHaveLength(1);
});

it("compares explicit durations, disabled timeouts and retries without interpreting expressions", () => {
  const before = 'test("a",f,100);it("b",{timeout:200,retry:1},f)';
  const after = 'test("a",f,0);it("b",{timeout:300,retry:2},f)';
  expect(compare(before, after).map((f) => f.detail)).toEqual(["100 to 0", "200 to 300", "1 to 2"]);
  expect(compare(after, before)).toEqual([]);
  expect(compare('test("a", f)', 'test("a", f, 100)')[0]?.detail).toContain("review");
  expect(compare('test("a", f, 100)', 'test("a", f)')[0]?.detail).toContain("inherited");
  expect(compare('it("a",f,100)', 'it("a",f,privateValue)')[0]?.detail).toBe(
    "expression changed (review)",
  );
  expect(compare("", 'spawn("git",{timeout:999}); test("new",f,500)')).toEqual([]);
});

it("checks boolean options and compares retry counts independently of delays", () => {
  const a = 'test("a",{skip:false,retry:{count:1,delay:50}},f)';
  const b = 'test("a",{skip:true,todo:true,retry:{count:2,delay:5}},f)';
  expect(compare(a, b).map((f) => f.kind)).toEqual(["skip", "todo", "retry"]);
  expect(compare(b, a)).toEqual([]);
  expect(compare(a, a.replace("50", "60"))).toEqual([]);
});

it("compares numeric test configuration and ignores unrelated options", () => {
  const a =
    "export default defineConfig({test:{testTimeout:100,hookTimeout:200,retry:1},timeout:300})";
  const b =
    "export default defineConfig({test:{testTimeout:200,hookTimeout:300,retry:2},timeout:400})";
  expect(compare(a, b, "vitest.config.ts").map((f) => f.kind)).toEqual([
    "testTimeout",
    "hookTimeout",
    "retry",
  ]);
  expect(compare(b, a, "vitest.config.ts")).toEqual([]);
  expect(
    compare("export default {retries:0}", "export default {retries:1}", "playwright.config.ts"),
  ).toHaveLength(1);
});

it("matches workflow jobs and named steps across reorders and reviews removal of a limit", () => {
  const a =
    "jobs:\n  build:\n    timeout-minutes: 4\n    steps:\n      - id: check\n        timeout-minutes: 2\n      - run: echo hello";
  const b =
    "jobs:\n  build:\n    # reason: slow host\n    timeout-minutes: 5\n    steps:\n      - run: echo hello\n      - id: check\n        timeout-minutes: 3";
  const file = ".github/workflows/ci.yml";
  expect(compare(a, b, file).map((f) => [f.detail, f.reason])).toEqual([
    ["4 to 5", true],
    ["2 to 3", false],
  ]);
  expect(compare(b, a, file)).toEqual([]);
  expect(compare("", a, file)).toEqual([]);
  expect(compare(a, a.replace("timeout-minutes: 4", "runs-on: linux"), file)[0]?.detail).toContain(
    "inherited",
  );
});

it("uses the requested base, respects moves and caps safe output including untracked files", () => {
  repo.write("old.test.ts", 'it.skip("t",f)');
  const base = repo.commit();
  repo.move("old.test.ts", "moved.test.ts");
  expect(maskingReport(repo.dir, base)).toBe("");
  repo.write(
    "bad warning.test.ts",
    '// reason: private\nit.skipIf(secret)("private",f);it.todo("x");it.todo("y");it.todo("z")',
  );
  const result = run(["masking", "--base", base]);
  expect(result.status).toBe(0);
  expect(result.stdout.trim().split("\n")).toHaveLength(4);
  expect(result.stdout).toContain("4 changes");
  expect(result.stdout).not.toMatch(/bad warning|secret|private/);
  expect(result.stdout).toContain("reason present");
  expect(result.stdout).toContain("add a reason");
  repo.write("broken.test.ts", "private(");
  expect(maskingReport(repo.dir, base)).toContain("1 files unavailable");
  expect(maskingReport(repo.dir, "badref")).toBe("Test masking advisory unavailable.");
});

it("keeps verify opt-in and preserves JSON and the underlying failure", () => {
  config({ lint: false, size: false, ratchet: false, extra: [{ id: "fail", run: "exit 1" }] });
  const base = repo.commit();
  repo.commit("CI head");
  repo.write("a.test.ts", 'test.todo("case")');
  const args = ["verify", "--ci", "--base", base];
  const invoke = (enabled: string, json = false) =>
    spawnSync(process.execPath, [cli, ...args, ...(json ? ["--json"] : [])], {
      cwd: repo.dir,
      encoding: "utf8",
      env: childEnv({ OD_HARNESS_MASKING: enabled }),
    });
  const disabled = invoke("");
  const enabled = invoke("1");
  expect(disabled.status).toBe(1);
  expect(disabled.stdout).not.toContain("masking");
  expect(enabled.status).toBe(1);
  expect(enabled.stdout).toContain("todo added");
  const json = invoke("1", true);
  expect(json.status).toBe(1);
  expect(JSON.parse(json.stdout)).toMatchObject({ exitCode: 1 });
  expect(json.stdout).not.toContain("masking");
});

it("keeps Playwright project, assertion and server timeouts separate", () => {
  const file = "playwright.config.ts";
  expect(
    compare(
      "const server={timeout:100}; export default {timeout:10,webServer:server}",
      "export default {timeout:100}",
      file,
    ).map((f) => f.detail),
  ).toEqual(["10 to 100"]);
  expect(
    compare("module.exports={timeout:100}", "module.exports={timeout:200}", file)[0]?.detail,
  ).toBe("100 to 200");
  const a = "export default {timeout:30,webServer:{timeout:120}}";
  expect(compare(a, "export default {timeout:120}", file).map((f) => f.detail)).toEqual([
    "30 to 120",
  ]);
  expect(
    compare(
      "export default {expect:{timeout:5},timeout:30}",
      "export default {timeout:20,expect:{timeout:4}}",
      file,
    ),
  ).toEqual([]);
  expect(compare("export default {}", "export default {webServer:{timeout:100}}", file)).toEqual(
    [],
  );
  expect(compare(a, "export default {}", file)[0]?.detail).toBe("30 to inherited (review)");
  const projects = 'export default {projects:[{name:"a",timeout:30},{name:"b",timeout:60}]}';
  expect(
    compare(
      projects,
      projects.replace("30", "60").replace('b",timeout:60', 'b",timeout:30'),
      file,
    ).map((f) => f.detail),
  ).toEqual(["30 to 60"]);
});

function projectConfig(options: string): string {
  return "export default {test:{projects:[" + options + "]}}";
}

it("checks removal of explicit Vitest limits and matches named projects across reordering", () => {
  const file = "vitest.config.ts";
  const a = "export default defineConfig({test:{testTimeout:10,hookTimeout:20}})";
  expect(compare(a, "export default defineConfig({test:{}})", file).map((f) => f.detail)).toEqual([
    "10 to inherited (review)",
    "20 to inherited (review)",
  ]);

  const one = '{test:{name:"a",testTimeout:30}}';
  const two = '{test:{name:"b",testTimeout:10}}';
  expect(
    compare(
      projectConfig(one + "," + two),
      projectConfig(two.replace("10", "15") + "," + one.replace("30", "20")),
      file,
    ).map((f) => f.detail),
  ).toEqual(["10 to 15"]);
});

it("recognizes tagged tables and does not reuse a changed skip for another file", () => {
  expect(compare("", 'it.skip.each`a | b`("case", f)')[0]?.kind).toBe("skip");
  const original = scan("a.test.ts", 'it.skipIf(a)("case", f)');
  const copy = scan("b.test.ts", 'it.skipIf(a)("case", f)');
  const edit = scan("a.test.ts", 'it.skipIf(b)("case", f)');
  expect(differences(original, [...edit, ...copy]).map((f) => f.detail)).toEqual([
    "condition changed (review)",
    "added",
  ]);
});
