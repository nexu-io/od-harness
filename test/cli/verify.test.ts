import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync, symlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { runAgentsDocs } from "../../src/cli/agents/docs.ts";
import { childEnv } from "../../src/cli/child-env.ts";
import type { DiagnosticReport, VerifyReport } from "../../src/cli/report.ts";
import { verifyBase } from "../../src/cli/verify-config.ts";
import { createRepo, type TempRepo } from "./repo.ts";

const cli = fileURLToPath(new URL("../../src/cli/index.ts", import.meta.url));
const oxlintBin = fileURLToPath(new URL("../../node_modules/.bin/oxlint", import.meta.url));
const dependencies = fileURLToPath(new URL("../../node_modules", import.meta.url));

let repo: TempRepo;
beforeEach(() => {
  repo = createRepo();
});
afterEach(() => repo.cleanup());

function run(args: string[], actions = false) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: repo.dir,
    encoding: "utf8",
    env: childEnv({
      OD_HARNESS_BASE: "HEAD",
      GITHUB_ACTIONS: String(actions),
      OD_HARNESS_NO_SLOT: "1",
    }),
  });
}

function verify(args: string[], expected: number): VerifyReport {
  const result = run(["verify", ...args]);
  expect(result.status, result.stderr || result.stdout).toBe(expected);
  expect(result.stderr).toBe("");
  return JSON.parse(result.stdout) as VerifyReport;
}

function expectVerifyError(args: string[], message: string): void {
  const result = run(["verify", ...args]);
  expect(result.status).toBe(2);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain(message);
}

function agentsDocsReport(): DiagnosticReport {
  const result = run(["agents", "docs", "--format", "json"]);
  return JSON.parse(result.stdout) as DiagnosticReport;
}

function annotations(output: string): string[] {
  return output.split("\n").filter((line) => /^::\w+ /.test(line));
}

function config(settings: object): void {
  repo.write(".harness/config.json", JSON.stringify({ verify: settings }));
}

it("resolves flag, environment, verify.base, then origin/main using the shared ancestor", () => {
  const main = repo.commit();
  repo.git("update-ref", "refs/remotes/origin/main", main);
  const pilot = repo.commit();
  repo.git("update-ref", "refs/remotes/origin/pilot/mfe", pilot);
  const environment = repo.commit();
  const flag = repo.commit();
  repo.git("switch", "--quiet", "--detach", "origin/pilot/mfe");
  const other = repo.commit("divergent pilot commit");
  repo.git("switch", "--quiet", "main");
  const testEnv = { OD_HARNESS_BASE: environment };
  expect(verifyBase(repo.dir, flag, "origin/pilot/mfe", testEnv)).toBe(flag);
  expect(verifyBase(repo.dir, undefined, "origin/pilot/mfe", testEnv)).toBe(environment);
  expect(verifyBase(repo.dir, undefined, "origin/pilot/mfe", {})).toBe(pilot);
  expect(verifyBase(repo.dir, undefined, undefined, {})).toBe(main);
  expect(verifyBase(repo.dir, other, undefined, {})).toBe(pilot);
});

it("reports a fetch hint for an unavailable ref and requires an explicit CI base", () => {
  repo.commit();
  expectVerifyError(
    ["--quick", "--base", "origin/pilot/mfe", "--json"],
    "git fetch origin pilot/mfe",
  );
  expectVerifyError(["--ci", "--json"], "requires --base");
});

it.each(["", " \t "])("ignores a blank OD_HARNESS_BASE (%j)", (envBase) => {
  const main = repo.commit();
  repo.git("update-ref", "refs/remotes/origin/main", main);
  const configured = repo.commit();
  const env = { OD_HARNESS_BASE: envBase };
  expect(verifyBase(repo.dir, undefined, configured, env)).toBe(configured);
  expect(verifyBase(repo.dir, undefined, undefined, env)).toBe(main);
});

it("reports a setup error for size in CI when the workflow has no event base or shared history", () => {
  config({ lint: false, ratchet: false });
  const base = repo.commit();
  const args = [cli, "verify", "--ci", "--base", "HEAD", "--json"];
  const missing = spawnSync(process.execPath, args, {
    cwd: repo.dir,
    encoding: "utf8",
    env: childEnv({ HARNESS_BASE_REF: "HEAD", OD_HARNESS_NO_SLOT: "1" }),
  });
  expect(missing.status).toBe(2);
  expect(missing.stderr).toMatch(/Fetch the intended base/);
  repo.git("switch", "--quiet", "--orphan", "unrelated");
  config({ lint: false, ratchet: false });
  repo.commit("unrelated root");
  expectVerifyError(["--ci", "--base", base, "--json"], "no merge base with");
});

it("rejects an explicitly empty base", () => {
  repo.commit();
  expectVerifyError(["--quick", "--base", "", "--json"], "--base needs a value");
});

it("checks committed, staged, working-tree and untracked changes, even under binary attributes", () => {
  repo.write(".gitattributes", "*.ts binary\n");
  repo.write(".gitignore", "ignored.ts\n");
  repo.write(".oxlintrc.json", '{"rules":{"no-debugger":"error"}}');
  repo.write("src/baseline.ts", "debugger;\n");
  repo.write("oxlint-suppressions.json", '{"src/baseline.ts":{"no-debugger":{"count":1}}}');
  repo.write("src/deleted.ts", "export const n = 1;\n");
  const base = repo.commit();
  repo.write("src/committed.ts", "export const n = 1;\n");
  repo.commit();
  repo.write("src/staged.ts", "export const n = 1;\n");
  repo.stage("src/staged.ts");
  repo.write("src/baseline.ts", "debugger;\ndebugger;\n");
  repo.write("untracked.ts", "export const n = 1;\n");
  repo.write("ignored.ts", "debugger;\n");
  repo.remove("src/deleted.ts");
  const result = verify(["--base", base, "--quick", "--json"], 1);
  expect(result.changedFiles).toEqual([
    "src/baseline.ts",
    "src/committed.ts",
    "src/staged.ts",
    "untracked.ts",
  ]);
  const lint = result.checks.find(({ id }) => id === "lint");
  expect(lint?.diagnostics).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        rule: "eslint/no-debugger",
        file: "src/baseline.ts",
        line: 2,
        isNew: true,
      }),
      expect.objectContaining({
        file: "src/baseline.ts",
        line: 1,
        message: expect.stringContaining("Frozen at 1"),
      }),
    ]),
  );
  expect(JSON.stringify(result)).not.toContain("oxlint --suppress-all");
});

it("checks every file in CI and agrees with the standalone gates on the same commit", () => {
  repo.write(".oxlintrc.json", '{"rules":{"no-debugger":"error"}}');
  repo.write("unchanged.ts", "debugger;\n");
  const base = repo.commit();
  expect(verify(["--quick", "--base", base, "--json"], 0).checks.map(({ id }) => id)).toEqual([
    "lint-scope",
    "size",
    "ratchet",
  ]);
  const lintScope = spawnSync(process.execPath, [cli, "lint-scope"], { cwd: repo.dir });
  const lint = spawnSync(oxlintBin, ["--deny-warnings"], { cwd: repo.dir });
  const size = spawnSync(process.execPath, [cli, "size", "--base", base], { cwd: repo.dir });
  const ratchet = spawnSync(process.execPath, [cli, "ratchet", "--base", base], { cwd: repo.dir });
  const statuses = [lintScope, lint, size, ratchet].map(({ status }) => status);
  expect(statuses).toEqual([0, 1, 0, 0]);
  expect(
    verify(["--ci", "--base", base, "--format=json"], 1).checks.map(({ id, status }) => [
      id,
      status,
    ]),
  ).toEqual([
    ["lint-scope", "passed"],
    ["lint", "failed"],
    ["size", "passed"],
    ["ratchet", "passed"],
  ]);
});

it("uses the workflow's default gate annotations in CI and keeps JSON free of annotations", () => {
  repo.write(".oxlintrc.json", '{"rules":{"no-debugger":"error","no-unused-vars":"warn"}}');
  repo.write("oxlint-suppressions.json", '{"src/lint.ts":{"no-console":{"count":1}}}');
  repo.write("src/lint.ts", "debugger;\nconst unused = 1;\n");
  const base = repo.commit();
  repo.write("src/sub%,:dir/.oxlintrc.json", "{}");
  repo.write("src/large.ts", "\n".repeat(801));
  repo.write("oxlint-suppressions.json", '{"src/lint.ts":{"no-console":{"count":2}}}');

  const oxlint = spawnSync(oxlintBin, ["--deny-warnings", "--format", "github"], {
    cwd: repo.dir,
    encoding: "utf8",
  });
  expect(oxlint.status).toBe(1);
  const scope = run(["lint-scope"], true);
  const size = run(["size", "--base", base], true);
  const ratchet = run(["ratchet", "--base", base], true);
  expect([scope.status, size.status, ratchet.status]).toEqual([1, 1, 1]);
  const expected = [scope.stderr, oxlint.stdout, size.stderr, ratchet.stderr].flatMap(annotations);
  expect(expected).toHaveLength(8);

  const args = ["verify", "--ci", "--base", base];
  const text = run([...args, "--format", "text"], true);
  const github = run([...args, "--format", "github"]);
  expect([text.status, github.status]).toEqual([1, 1]);
  expect(annotations(text.stderr).toSorted()).toEqual(expected.toSorted());
  expect(annotations(github.stderr).toSorted()).toEqual(expected.toSorted());
  expect(text.stderr).toContain("lint-scope: failed");
  expect(annotations(run(args).stderr)).toEqual([]);

  const json = run([...args, "--format", "json"], true);
  expect(json.status).toBe(1);
  expect(json.stderr).toBe("");
  const report = JSON.parse(json.stdout) as VerifyReport;
  expect(report.ok).toBe(false);
  expect(report.diagnostics).toEqual(report.checks.flatMap((check) => check.diagnostics));
  expect(report.checks.map(({ id }) => id)).toEqual(["lint-scope", "lint", "size", "ratchet"]);
  expect(report.diagnostics).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: "alternate-config", line: 1 }),
      expect.objectContaining({ kind: "lint", rule: "eslint/no-debugger", line: 1 }),
      expect.objectContaining({ kind: "size-limit", line: 801 }),
      expect.objectContaining({ kind: "suppression-growth" }),
    ]),
  );
});

it("compacts repeated lint text by rule and message and keeps every structured diagnostic", () => {
  const plugin = new URL("../../src/plugin/index.ts", import.meta.url);
  repo.write(
    "fixture-plugin.mjs",
    `import plugin from ${JSON.stringify(plugin.href)};
export default { rules: {
  "no-raw-storage": plugin.rules["no-raw-storage"],
  "other-storage": plugin.rules["no-raw-storage"],
} };`,
  );
  repo.write(
    ".oxlintrc.json",
    JSON.stringify({
      plugins: [],
      categories: { correctness: "off" },
      jsPlugins: [{ name: "od", specifier: "./fixture-plugin.mjs" }],
      rules: { "od/no-raw-storage": "error" },
      overrides: [
        {
          files: ["other.ts"],
          rules: { "od/no-raw-storage": "off", "od/other-storage": "error" },
        },
      ],
    }),
  );
  repo.commit();
  repo.write(
    "repeat.ts",
    [
      ...Array.from(
        { length: 20 },
        (_, i) => `export const v${i} = localStorage.getItem("k${i}");`,
      ),
      'export const s = sessionStorage.getItem("s");',
    ].join("\n"),
  );
  repo.write("other.ts", 'export const v = localStorage.getItem("k");\n');
  const args = ["verify", "--quick"];
  const text = run(args);
  expect(text.status, text.stderr).toBe(1);
  expect(Buffer.byteLength(text.stdout + text.stderr)).toBeLessThanOrEqual(4096);
  expect(text.stderr).toContain('"repeat.ts":1:19 [od/no-raw-storage] Violation: localStorage');
  expect(text.stderr).toContain('"repeat.ts":21:18 [od/no-raw-storage] Violation: sessionStorage');
  expect(text.stderr).toContain('"other.ts":1:18 [od/other-storage] Violation: localStorage');
  expect(text.stderr.match(/Fix: Use the repository's storage wrapper/g)).toHaveLength(3);
  expect(text.stderr.match(/^  "repeat\.ts":\d+:\d+$/gm)).toHaveLength(9);
  expect(text.stderr).toContain('  10 more locations in "repeat.ts". Use --format json');

  const json = run([...args, "--format", "json"], true);
  expect(json.status).toBe(1);
  expect(json.stderr).toBe("");
  const report = JSON.parse(json.stdout) as VerifyReport;
  expect(report.diagnostics).toHaveLength(22);
  expect(report.diagnostics).toEqual(report.checks.flatMap((check) => check.diagnostics));
  for (const item of report.diagnostics) {
    expect(item).toMatchObject({
      message: expect.stringContaining("access bypasses the storage wrapper"),
      fix: expect.stringContaining("the shell SDK storage capability"),
      exemption: expect.stringContaining("owner-reviewed"),
      docs: expect.stringContaining("docs/rules/no-raw-storage.md"),
    });
  }

  const github = run([...args, "--format", "github"]);
  expect(github.status).toBe(1);
  expect(annotations(github.stderr)).toHaveLength(22);
  expect(github.stderr.match(/Fix: Use the repository's storage wrapper/g)).toHaveLength(22);
  expect(github.stderr).toContain("::error file=repeat.ts,line=20::Violation: localStorage");
  expect(github.stderr).not.toContain("more locations");
  const textActions = run(args, true);
  expect(textActions.status).toBe(1);
  expect(annotations(textActions.stderr).toSorted()).toEqual(annotations(github.stderr).toSorted());
});

it("keeps HEAD in CI ratchet guidance for working-tree changes", () => {
  config({ lint: false, size: false });
  repo.write("src/lint.ts", 'console.log("example");\n');
  repo.write("oxlint-suppressions.json", '{"src/lint.ts":{"no-console":{"count":1}}}');
  const base = repo.commit();
  repo.write("oxlint-suppressions.json", '{"src/lint.ts":{"no-console":{"count":2}}}');

  const report = verify(["--ci", "--base", "HEAD", "--json"], 1);
  expect(report.base).toBe(base);
  expect(report.diagnostics).toEqual([
    expect.objectContaining({
      kind: "suppression-growth",
      fix: expect.stringContaining("restore oxlint-suppressions.json from HEAD,"),
    }),
  ]);
});

it.each(["text", "github"])("rejects --json with --format %s", (format) => {
  repo.commit();
  expectVerifyError(["--json", "--format", format], `--json conflicts with --format ${format}`);
});

it("reports check setup failures on stderr when JSON is requested", () => {
  config({ lint: false, size: false, ratchet: false, extra: [{ id: "setup", run: "exit 127" }] });
  repo.commit();
  expectVerifyError(["--format", "json"], "exit 127 exited with status 127");
});

it("checks lint scope in every mode unless explicitly skipped", () => {
  config({ lint: false, size: false, ratchet: false });
  repo.write("nested/.oxlintrc.json", "{}");
  const base = repo.commit();
  expect(spawnSync(process.execPath, [cli, "lint-scope"], { cwd: repo.dir }).status).toBe(1);
  for (const mode of [[], ["--quick"], ["--ci"]]) {
    expect(verify([...mode, "--base", base, "--json"], 1).checks).toMatchObject([
      {
        id: "lint-scope",
        status: "failed",
        diagnostics: [
          {
            file: "nested/.oxlintrc.json",
            fix: expect.stringContaining("Remove this configuration"),
          },
        ],
      },
    ]);
  }
  expect(verify(["--quick", "--skip", "lint-scope", "--json"], 0).checks).toEqual([]);
  expect(
    verify(["--ci", "--base", base, "--skip", "lint-scope", "--json"], 1).checks,
  ).toMatchObject([{ id: "setup", diagnostics: [{ kind: "verify/no-checks" }] }]);
  expectVerifyError(["--skip", "unknown", "--json"], "--skip accepts lint-scope");
});

it("uses a divergent base in CI and the shared ancestor locally", () => {
  config({ lint: false, ratchet: false });
  repo.write("src/large.ts", "\n".repeat(820));
  const ancestor = repo.commit();
  repo.write("src/large.ts", "\n".repeat(805));
  const base = repo.commit();
  repo.git("switch", "--quiet", "-c", "topic", ancestor);
  repo.write("src/topic.ts", "export const topic = 2;");
  repo.commit();

  const size = spawnSync(process.execPath, [cli, "size", "--base", base, "--format=json"], {
    cwd: repo.dir,
    encoding: "utf8",
  });
  expect(size.status, size.stderr || size.stdout).toBe(1);
  const ci = verify(["--ci", "--base", base, "--json"], 1);
  expect(ci.base).toBe(base);
  expect(ci.checks.find(({ id }) => id === "size")).toMatchObject({
    id: "size",
    status: "failed",
    diagnostics: JSON.parse(size.stdout).diagnostics,
  });
  expect(verify(["--base", base, "--json"], 0).base).toBe(ancestor);
  expect(verify(["--quick", "--base", base, "--json"], 0).base).toBe(ancestor);
});

function recordingTest(name: string): string {
  return `import { appendFileSync } from "node:fs";
import { test } from "node:test";
test(${JSON.stringify(name)}, () => appendFileSync("seen.txt", ${JSON.stringify(name + "\n")}));
`;
}

it("runs prefix matches in the same directory and roots, and also runs changed tests", () => {
  config({
    lint: false,
    tests: [{ id: "project", runner: "node-test", paths: ["src/**"], roots: ["tests"] }],
  });
  repo.write(".gitignore", "seen.txt\n");
  repo.write("src/Widget.view.ts", "export const value = 1;\n");
  repo.write("src/WidgetTabs.test.mjs", recordingTest("same directory"));
  repo.write("tests/nested/WidgetFocus.test.mjs", recordingTest("configured root"));
  repo.write("unrelated/Widget.test.mjs", recordingTest("wrong root"));
  repo.write("src/Other.test.mjs", recordingTest("unchanged and unrelated"));
  const base = repo.commit();
  repo.write("src/Widget.view.ts", "export const value = 2;\n");
  repo.write("tests/Independent.test.mjs", recordingTest("changed test"));
  verify(["--quick", "--base", base, "--json"], 0);
  const result = verify(["--base", base, "--json"], 0);
  expect(result.checks.find(({ id }) => id === "tests/project")?.status).toBe("passed");
  expect(
    readFileSync(path.join(repo.dir, "seen.txt"), "utf8").trim().split("\n").toSorted(),
  ).toEqual(["changed test", "configured root", "same directory"]);
});

it("runs typecheck, related tests and extras when only a source file is deleted", () => {
  config({
    size: false,
    ratchet: false,
    typecheck: [{ id: "app", paths: ["src/**"], run: "node src/use.ts" }],
    tests: [{ id: "app", runner: "node-test", paths: ["src/**"], roots: ["tests"] }],
    extra: [{ id: "source", when: "src/**", run: "node src/use.ts" }],
  });
  repo.write("src/Widget.ts", "export const value = 1;");
  repo.write("src/use.ts", 'import { value } from "./Widget.ts"; console.log(value);');
  repo.write(
    "tests/Widget.test.mjs",
    'import { test } from "node:test"; import { value } from "../src/Widget.ts"; test("widget", () => {});',
  );
  const base = repo.commit();
  repo.remove("src/Widget.ts");

  const result = verify(["--base", base, "--json"], 1);
  expect(result.changedFiles).toEqual([]);
  expect(result.checks.map(({ id, status }) => [id, status])).toEqual([
    ["lint-scope", "passed"],
    ["typecheck/app", "failed"],
    ["tests/app", "failed"],
    ["extra/source", "failed"],
  ]);
  expect(result.checks.find(({ id }) => id === "typecheck/app")?.diagnostics[0]?.message).toContain(
    "ERR_MODULE_NOT_FOUND",
  );
  expect(result.checks.find(({ id }) => id === "tests/app")?.diagnostics[0]?.message).toContain(
    "Widget.test.mjs",
  );
  expect(result.checks.find(({ id }) => id === "extra/source")?.diagnostics[0]?.message).toContain(
    "ERR_MODULE_NOT_FOUND",
  );
});

it("skips the test project when only a test file is deleted", () => {
  config({
    lint: false,
    size: false,
    ratchet: false,
    tests: [{ id: "node", runner: "node-test" }],
  });
  repo.write("src/Widget.test.mjs", recordingTest("removed"));
  const base = repo.commit();
  repo.remove("src/Widget.test.mjs");
  expect(verify(["--base", base, "--json"], 0).checks).toMatchObject([
    { id: "lint-scope", status: "passed" },
  ]);
});

it("skips the test project when the deleted source has no surviving tests", () => {
  config({
    lint: false,
    size: false,
    ratchet: false,
    typecheck: [{ id: "app", paths: ["src/**"], run: "exit 0" }],
    tests: [{ id: "app", runner: "node-test", paths: ["src/**"] }],
  });
  repo.write("src/dead.ts", "export const value = 1;");
  repo.write("src/dead.test.mjs", recordingTest("removed"));
  const base = repo.commit();
  repo.remove("src/dead.ts");
  repo.remove("src/dead.test.mjs");

  const result = verify(["--base", base, "--json"], 0);
  expect(result.checks.find(({ id }) => id === "typecheck/app")?.status).toBe("passed");
  expect(result.checks.some(({ id }) => id === "tests/app")).toBe(false);
});

it("selects changed tests in a project's paths or roots even with a broad glob", () => {
  config({
    lint: false,
    size: false,
    ratchet: false,
    tests: [
      {
        id: "pkg-a",
        runner: "node-test",
        paths: ["packages/a/**"],
        roots: ["tests/a"],
        glob: "**/*.test.mjs",
      },
    ],
  });
  const base = repo.commit();
  repo.write("packages/b/Other.test.mjs", 'throw new Error("outside the project");');
  expect(verify(["--base", base, "--json"], 0).checks.some(({ id }) => id === "tests/pkg-a")).toBe(
    false,
  );

  repo.write("packages/a/Widget.test.mjs", recordingTest("in paths"));
  repo.write("tests/a/Widget.test.mjs", recordingTest("in roots"));
  expect(verify(["--base", base, "--json"], 0).checks).toContainEqual(
    expect.objectContaining({ id: "tests/pkg-a", status: "passed" }),
  );
  expect(
    readFileSync(path.join(repo.dir, "seen.txt"), "utf8").trim().split("\n").toSorted(),
  ).toEqual(["in paths", "in roots"]);
});

it("filters changed tests by their project glob before selecting the project", () => {
  config({
    lint: false,
    size: false,
    ratchet: false,
    tests: [
      {
        id: "cloud",
        runner: "node-test",
        paths: ["tests/**"],
        glob: "tests/cloud/*.test.mjs",
      },
    ],
  });
  const base = repo.commit();
  repo.write("tests/other/Widget.test.mjs", 'throw new Error("outside the glob");');
  expect(verify(["--base", base, "--json"], 0).checks).toMatchObject([
    { id: "lint-scope", status: "passed" },
  ]);
  repo.write(
    "tests/cloud/Widget.test.mjs",
    'import { test } from "node:test"; test("runs", () => {});',
  );
  expect(verify(["--base", base, "--json"], 0).checks).toMatchObject([
    { id: "lint-scope", status: "passed" },
    { id: "tests/cloud", status: "passed" },
  ]);
});

it("fails when a selected project has no matching test file", () => {
  config({
    lint: false,
    size: false,
    ratchet: false,
    tests: [{ id: "node", runner: "node-test" }],
  });
  const base = repo.commit();
  repo.write("src/Changed.ts", "export const value = 1;\n");
  const result = verify(["--base", base, "--json"], 1);
  expect(result.checks.find(({ id }) => id === "tests/node")?.diagnostics[0]).toMatchObject({
    kind: "tests/node",
    message: expect.stringContaining("No test files matched"),
  });
});

it("fails when Vitest selects zero files, even with passWithNoTests enabled", () => {
  repo.write(".gitignore", "node_modules/\n");
  symlinkSync(dependencies, path.join(repo.dir, "node_modules"), "junction");
  config({
    lint: false,
    size: false,
    ratchet: false,
    tests: [{ id: "vitest", runner: "vitest", config: "vitest.config.mjs" }],
  });
  repo.write(
    "vitest.config.mjs",
    'export default {test:{include:["wrong/**/*.test.ts"],passWithNoTests:true}};',
  );
  repo.write("src/Widget.ts", "export const value = 1;\n");
  repo.write("src/Widget.test.ts", 'import { test } from "vitest"; test("runs", () => {});');
  const base = repo.commit();
  repo.write("src/Widget.ts", "export const value = 2;\n");
  const result = verify(["--base", base, "--json"], 1);
  expect(result.checks.find(({ id }) => id === "tests/vitest")?.diagnostics[0]?.message).toBe(
    "Vitest ran zero test files.",
  );
});

it("runs Vitest installed beside the project config through Node", () => {
  repo.write(".gitignore", "node_modules/\n");
  repo.write("node_modules/.bin/vitest", "#!/bin/sh\nexit 93\n");
  chmodSync(path.join(repo.dir, "node_modules/.bin/vitest"), 0o755);
  config({
    lint: false,
    size: false,
    ratchet: false,
    tests: [{ id: "studio", runner: "vitest", config: "studio/vitest.config.mjs" }],
  });
  repo.write("studio/vitest.config.mjs", 'export default { root: "studio" };');
  symlinkSync(dependencies, path.join(repo.dir, "studio/node_modules"), "junction");
  const base = repo.commit();
  repo.write("studio/src/Widget.test.ts", 'import { test } from "vitest"; test("runs", () => {});');
  expect(verify(["--base", base, "--json"], 0).checks).toMatchObject([
    { id: "lint-scope", status: "passed" },
    { id: "tests/studio", status: "passed" },
  ]);
});

it("applies extra path filters in quick and default mode", () => {
  config({
    lint: false,
    size: false,
    ratchet: false,
    extra: [{ id: "docs", run: "exit 0", when: "docs/**", quick: true }],
  });
  const base = repo.commit();
  repo.write("src/Widget.ts", "export const value = 1;");
  for (const mode of [[], ["--quick"]]) {
    expect(verify([...mode, "--base", base, "--json"], 0).checks).toMatchObject([
      { id: "lint-scope", status: "passed" },
    ]);
  }
  repo.write("docs/guide.md", "Guide");
  for (const mode of [[], ["--quick"]]) {
    expect(verify([...mode, "--base", base, "--json"], 0).checks).toMatchObject([
      { id: "lint-scope", status: "passed" },
      { id: "extra/docs", status: "passed" },
    ]);
  }
});

it("runs only applicable checks and schedules no more than three concurrently", () => {
  repo.write(".gitignore", "events\n");
  repo.write(
    "task.mjs",
    `
    import { appendFileSync } from "node:fs";
    const [id] = process.argv.slice(2);
    appendFileSync("events", "start " + id + "\\n");
    await new Promise((resolve) => setTimeout(resolve, 500));
    appendFileSync("events", "end " + id + "\\n");
  `,
  );
  config({
    lint: false,
    size: false,
    ratchet: false,
    clones: true,
    unused: true,
    typecheck: ["a", "b", "c", "d"].map((id) => ({
      id,
      run: `node task.mjs ${id}`,
      paths: ["src/**"],
    })),
    prepare: [{ run: "node task.mjs prepare", when: "typecheck" }],
    agentsDocs: { paths: ["reference.md"] },
    extra: [
      { id: "quick", run: "node task.mjs extra", quick: true, when: ["src/**"] },
      { id: "slow", run: "node task.mjs slow", when: "always" },
    ],
  });
  const base = repo.commit();
  repo.write("src/Changed.ts", "export const value = 1;\n");
  repo.write("reference.md", "reference\n");
  const result = verify(["--quick", "--base", base, "--json"], 0);
  expect(result.checks.map(({ id }) => id)).toEqual([
    "lint-scope",
    "agents-docs",
    "prepare/1",
    "typecheck/a",
    "typecheck/b",
    "typecheck/c",
    "typecheck/d",
    "extra/quick",
  ]);
  const events = readFileSync(path.join(repo.dir, "events"), "utf8").trim().split("\n");
  let active = 0;
  let max = 0;
  for (const event of events) {
    active += event.startsWith("start ") ? 1 : -1;
    max = Math.max(max, active);
  }
  expect(max).toBe(3);
  expect(events.indexOf("end prepare")).toBeLessThan(events.indexOf("start a"));
});

it("reports the agents docs diagnostics in process when a linked file is deleted", () => {
  config({
    lint: false,
    size: false,
    ratchet: false,
    agentsDocs: {},
  });
  repo.write("AGENTS.md", "Read [the guide](docs/quick%20start.md).\n");
  repo.write("docs/quick start.md", "Guide\n");
  const base = repo.commit();
  repo.write("unrelated.txt", "changed\n");
  expect(verify(["--quick", "--base", base, "--json"], 0).checks).toMatchObject([
    { id: "lint-scope", status: "passed" },
  ]);
  repo.remove("docs/quick start.md");
  const result = verify(["--quick", "--base", base, "--json"], 1);
  expect(result.checks).toMatchObject([
    { id: "lint-scope", status: "passed" },
    {
      id: "agents-docs",
      status: "failed",
      diagnostics: [
        {
          kind: "link",
          file: "AGENTS.md",
          line: 1,
          message: expect.stringContaining("docs/quick%20start.md:"),
          fix: expect.any(String),
        },
      ],
    },
  ]);
  expect(result.checks.find(({ id }) => id === "agents-docs")?.diagnostics).toEqual(
    agentsDocsReport().diagnostics,
  );
});

it("checks agent instructions after removing an ignore from the harness config", () => {
  const settings = { lint: false, size: false, ratchet: false, agentsDocs: {} };
  repo.write("AGENTS.md", "[Guide](docs/missing.md)\n");
  repo.write(
    ".harness/config.json",
    JSON.stringify({ verify: settings, agentsDocs: { ignore: ["docs/missing.md"] } }),
  );
  expect(runAgentsDocs({ cwd: repo.dir }).ok).toBe(true);
  const base = repo.commit();
  config(settings);

  const result = verify(["--quick", "--base", base, "--json"], 1);
  expect(result.checks.find(({ id }) => id === "agents-docs")).toMatchObject({
    status: "failed",
    diagnostics: [
      { kind: "link", file: "AGENTS.md", message: expect.stringContaining("docs/missing.md:") },
    ],
  });
});

it.each(["", "apps/web/"])("checks agent instructions after removing %s.gitignore rules", (dir) => {
  config({ lint: false, size: false, ratchet: false, agentsDocs: {} });
  repo.write(`${dir}.gitignore`, "dist/bundle.js\n");
  repo.write(`${dir}AGENTS.md`, "Output goes to `dist/bundle.js`.\n");
  repo.write(`${dir}dist/README.md`, "Build output\n");
  const base = repo.commit();
  expect(runAgentsDocs({ cwd: repo.dir }).ok).toBe(true);
  repo.write(`${dir}.gitignore`, "\n");

  const docs = runAgentsDocs({ cwd: repo.dir });
  expect(docs.findings).toMatchObject([{ file: `${dir}AGENTS.md`, target: "dist/bundle.js" }]);
  const result = verify(["--quick", "--base", base, "--json"], 1);
  expect(result.checks.find(({ id }) => id === "agents-docs")?.diagnostics).toEqual(
    agentsDocsReport().diagnostics,
  );
});

it("checks a character class directory glob when its last matching file is deleted", () => {
  config({ lint: false, size: false, ratchet: false, agentsDocs: {} });
  repo.write("AGENTS.md", "Read `docs/[ab]/`.\n");
  repo.write("docs/a/guide.md", "Guide\n");
  repo.write("docs/c/other.md", "Other guide\n");
  const base = repo.commit();
  expect(runAgentsDocs({ cwd: repo.dir }).ok).toBe(true);
  repo.remove("docs/a/guide.md");

  const result = verify(["--quick", "--base", base, "--json"], 1);
  expect(result.checks.find(({ id }) => id === "agents-docs")).toMatchObject({
    status: "failed",
    diagnostics: [
      {
        kind: "path",
        file: "AGENTS.md",
        message: "docs/[ab]/: No tracked file matches this path.",
      },
    ],
  });
});

it("runs configured full test and extra commands in CI regardless of changed paths", () => {
  config({
    lint: false,
    size: false,
    ratchet: false,
    tests: [
      {
        id: "node",
        runner: "node-test",
        paths: ["src/**"],
        run: "node --test tests/Smoke.test.mjs",
      },
    ],
    extra: [{ id: "ci", run: 'test -n "$HARNESS_BASE_REF"', when: ["src/**"] }],
  });
  repo.write("tests/Smoke.test.mjs", 'import { test } from "node:test"; test("smoke", () => {});');
  const base = repo.commit();
  const local = verify(["--base", base, "--json"], 0);
  expect(local.checks).toMatchObject([{ id: "lint-scope", status: "passed" }]);
  const ci = verify(["--ci", "--base", base, "--json"], 0);
  expect(ci.checks.map(({ id, status }) => [id, status])).toEqual([
    ["lint-scope", "passed"],
    ["tests/node", "passed"],
    ["extra/ci", "passed"],
  ]);
});

it("rejects malformed or ambiguous runtime evidence rules", () => {
  const valid = { id: "shell.png", kind: "screenshot", paths: ["apps/**"], run: "capture" };
  for (const invalid of [
    { id: "../unsafe" },
    { kind: "" },
    { paths: [] },
    { paths: ["apps/{one,two}"] },
    { run: "" },
    { ci: "true" },
  ]) {
    config({ evidence: [{ ...valid, ...invalid }] });
    expectVerifyError(["--quick"], "verify.evidence[0]");
  }
  config({ evidence: [valid, valid] });
  expectVerifyError(["--quick"], "verify.evidence[1].id");
});
