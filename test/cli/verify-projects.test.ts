import { chmodSync, readFileSync, symlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { runAgentsDocs } from "../../src/cli/agents/docs.ts";
import type { DiagnosticReport } from "../../src/cli/report.ts";
import { repo } from "./repo-fixture.ts";
import { config, expectVerifyError, run, verify } from "./verify-fixture.ts";

const dependencies = fileURLToPath(new URL("../../node_modules", import.meta.url));

function agentsDocsReport(): DiagnosticReport {
  const result = run(["agents", "docs", "--format", "json"]);
  return JSON.parse(result.stdout) as DiagnosticReport;
}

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
  repo.commit("CI head");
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
