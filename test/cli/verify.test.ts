import { spawnSync } from "node:child_process";
import { readFileSync, symlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { childEnv } from "../../src/cli/child-env.ts";
import type { Finding } from "../../src/cli/reporter.ts";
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

interface Report {
  mode: string;
  base: string;
  changedFiles: string[];
  exitCode: number;
  checks: { id: string; status: string; findings: Finding[] }[];
}

function verify(args: string[], expected: number): Report {
  const result = spawnSync(process.execPath, [cli, "verify", ...args], {
    cwd: repo.dir,
    encoding: "utf8",
    env: childEnv({ OD_HARNESS_BASE: "HEAD" }),
  });
  expect(result.status, result.stderr || result.stdout).toBe(expected);
  expect(result.stderr).toBe("");
  return JSON.parse(result.stdout) as Report;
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
  const missing = verify(["--quick", "--base", "origin/pilot/mfe", "--json"], 2);
  expect(missing.checks[0]?.findings[0]?.message).toContain("git fetch origin pilot/mfe");
  const absent = verify(["--ci", "--json"], 2);
  expect(absent.checks[0]?.findings[0]?.message).toContain("requires --base");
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
  expect(lint?.findings).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        ruleId: "eslint/no-debugger",
        file: "src/baseline.ts",
        line: 2,
        isNew: true,
      }),
      expect.objectContaining({
        file: "src/baseline.ts",
        line: null,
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
    "size",
    "ratchet",
  ]);
  const lint = spawnSync(oxlintBin, ["--deny-warnings"], { cwd: repo.dir });
  const size = spawnSync(process.execPath, [cli, "size"], { cwd: repo.dir });
  const ratchet = spawnSync(process.execPath, [cli, "ratchet", "--base", base], { cwd: repo.dir });
  const statuses = [lint, size, ratchet].map(({ status }) => status);
  expect(statuses).toEqual([1, 0, 0]);
  expect(
    verify(["--ci", "--base", base, "--format=json"], 1).checks.map(({ id, status }) => [
      id,
      status,
    ]),
  ).toEqual([
    ["lint", "failed"],
    ["size", "passed"],
    ["ratchet", "passed"],
  ]);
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
  expect(readFileSync(path.join(repo.dir, "seen.txt"), "utf8").trim().split("\n").toSorted()).toEqual([
    "changed test",
    "configured root",
    "same directory",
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
  expect(result.checks[0]?.findings[0]).toMatchObject({
    ruleId: "tests/node",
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
  expect(result.checks[0]?.findings[0]?.message).toBe("Vitest ran zero test files.");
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
    agentsDocs: { run: "node task.mjs docs", paths: ["reference.md"] },
    extra: [
      { id: "quick", run: "node task.mjs extra", quick: true, when: ["elsewhere/"] },
      { id: "slow", run: "node task.mjs slow", when: "always" },
    ],
  });
  const base = repo.commit();
  repo.write("src/Changed.ts", "export const value = 1;\n");
  repo.write("reference.md", "reference\n");
  const result = verify(["--quick", "--base", base, "--json"], 0);
  expect(result.checks.map(({ id }) => id)).toEqual([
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

it("runs the instruction checker for a deleted document reference", () => {
  config({
    lint: false,
    size: false,
    ratchet: false,
    agentsDocs: { run: "node -e 'process.exit(0)'" },
  });
  repo.write("AGENTS.md", "Read [the guide](docs/guide.md).\n");
  repo.write("docs/guide.md", "Guide\n");
  const base = repo.commit();
  repo.write("unrelated.txt", "changed\n");
  expect(verify(["--quick", "--base", base, "--json"], 0).checks).toEqual([]);
  repo.remove("docs/guide.md");
  expect(verify(["--quick", "--base", base, "--json"], 0).checks.map(({ id }) => id)).toEqual([
    "agents-docs",
  ]);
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
  expect(local.checks).toEqual([]);
  const ci = verify(["--ci", "--base", base, "--json"], 0);
  expect(ci.checks.map(({ id, status }) => [id, status])).toEqual([
    ["tests/node", "passed"],
    ["extra/ci", "passed"],
  ]);
});
