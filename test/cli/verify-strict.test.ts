import { symlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, expect, it } from "vitest";
import { repo } from "./repo-fixture.ts";
import { config, expectVerifyError, run, verify } from "./verify-fixture.ts";

beforeEach(() => {
  repo.commit("CI base");
});

const off = { lint: false, size: false, ratchet: false };
const ci = ["--ci", "--base", "HEAD^", "--json"];
const strict = [...ci, "--strict-checks"];
const project = { id: "app", runner: "node-test" };

it("rejects misspelled keys only in strict CI", () => {
  config({ ...off, clonse: true });
  repo.commit();
  verify(ci, 0);
  expectVerifyError(strict, "verify.clonse");
  config({ ...off, tests: [{ ...project, runs: "exit 2" }] });
  expectVerifyError(strict, "verify.tests[0].runs");
  expectVerifyError(["--strict-checks"], "requires --ci");
  expectVerifyError(
    [...ci, "--require-checks", "lint"],
    "--require-checks requires --strict-checks, --advisory or --result-file",
  );
});

it("rejects a misspelled top-level config key only in strict CI", () => {
  repo.write(".harness/config.json", JSON.stringify({ verfy: { clones: true, unused: true } }));
  repo.write(".oxlintrc.json", '{"rules":{"no-debugger":"error"}}');
  repo.write("src.ts", "export {}");
  repo.commit();
  verify(ci, 0);
  expectVerifyError(strict, "unknown key verfy");
  repo.write(".harness/config.json", JSON.stringify({ verify: off, "a\nb": {} }));
  repo.commit();
  expectVerifyError(strict, "unknown key a\\u000ab");
  repo.write(
    ".harness/config.json",
    JSON.stringify({
      verify: off,
      hooks: {},
      size: {},
      clones: {},
      comments: {},
      agents: {},
      agentsDocs: {},
      openapiCompat: {},
    }),
  );
  repo.commit();
  verify(strict, 0);
});

it("checks required IDs before running commands and rejects an empty selection", () => {
  config(off);
  repo.commit();
  expectVerifyError(
    [...strict, "--require-checks=lint-scope,clones"],
    "Missing required checks: clones",
  );
  verify([...ci, "--skip", "lint-scope"], 1);
  expectVerifyError([...strict, "--skip", "lint-scope"], "No CI checks are enabled");
  config({ ...off, extra: [{ id: "docs", run: "true" }] });
  verify([...strict, "--require-checks=lint-scope", "--require-checks=extra/docs"], 0);
  expectVerifyError([...strict, "--require-checks=lint-scope,"], "empty");
});

it("rejects duplicate check IDs in strict CI", () => {
  config({ ...off, tests: [project, project] });
  repo.commit();
  expectVerifyError(strict, "Duplicate CI check IDs.");
});

it("treats failed preparation and skipped tests as unverified, even with other findings", () => {
  config({
    ...off,
    prepare: [{ run: "exit 1" }],
    tests: [project],
    extra: [{ id: "docs", run: "exit 1", findingExitCodes: [1] }],
  });
  repo.commit();
  verify(ci, 1);
  const result = run(["verify", ...strict]);
  expect(result.status).toBe(2);
  expect(result.stderr).toContain("prepare/1: error");
  expect(result.stderr).toContain("tests/app: skipped");
  expect(result.stderr).toContain("extra/docs: failed");
});

it.each(["tests", "typecheck", "extra"])(
  "requires declared finding codes for %s commands",
  (section) => {
    const command = {
      id: "app",
      run: "exit 2",
      ...(section === "tests" && { runner: "node-test" }),
    };
    config({ ...off, [section]: [command] });
    repo.commit();
    verify(ci, 1);
    expectVerifyError(strict, section + "/app: error");
    config({ ...off, [section]: [{ ...command, findingExitCodes: [2] }] });
    expect(verify(strict, 1).checks.at(-1)).toMatchObject({ status: "failed", rawExit: 2 });
    config({ ...off, [section]: [{ ...command, findingExitCodes: [127] }] });
    expectVerifyError(strict, "findingExitCodes");
  },
);

it("rejects zero tests even when the command declares exit 1", () => {
  config({
    ...off,
    tests: [{ ...project, run: "echo '# tests 0'; exit 1", findingExitCodes: [1] }],
  });
  repo.commit();
  verify(ci, 1);
  expectVerifyError(strict, "zero tests");
  config({ ...off, tests: [project] });
  expectVerifyError(strict, "zero tests");
  repo.write("app.test.mjs", 'import {test} from "node:test"; test("bad",()=>{throw Error()})');
  verify(strict, 1);
});

it("treats exitCode in a Node assertion diff as a finding", () => {
  config({ ...off, tests: [project] });
  repo.write(
    "app.test.mjs",
    `import { test } from "node:test";
     import assert from "node:assert/strict";
     test("exit status", () => assert.deepEqual({ exitCode: 1 }, { exitCode: 2 }));`,
  );
  repo.commit();
  expect(verify(strict, 1).checks.at(-1)).toMatchObject({ status: "failed", rawExit: 1 });
});

it.each([
  ["const = ;", "SyntaxError"],
  ['import "./missing-module.mjs";', "ERR_MODULE_NOT_FOUND"],
])("reports the cause of a Node test file crash (%s)", (source, cause) => {
  config({ ...off, tests: [project] });
  repo.write("app.test.mjs", source);
  repo.commit();
  expectVerifyError(strict, cause);
});

function linkVitest(): void {
  repo.write(".gitignore", "node_modules/\n");
  repo.commit();
  symlinkSync(
    fileURLToPath(new URL("../../node_modules", import.meta.url)),
    path.join(repo.dir, "node_modules"),
    "junction",
  );
}

it.each(["beforeAll", "afterAll"])("reports the failed Vitest suite and %s error", (hook) => {
  config({ ...off, tests: [{ id: "app", runner: "vitest" }] });
  repo.write(
    "app.test.mjs",
    `import { it, ${hook} } from "vitest";
     ${hook}(() => { throw Error("${hook} boom"); });
     it("ok", () => {});`,
  );
  linkVitest();
  expectVerifyError(strict, `app.test.mjs: ${hook} boom`);
});

it("requires a readable Vitest report with executed tests and distinguishes failed assertions from setup", () => {
  config({ ...off, tests: [{ id: "app", runner: "vitest", config: "absent.mjs" }] });
  linkVitest();
  verify(ci, 1);
  expectVerifyError(strict, "tests/app: error");
  config({ ...off, tests: [{ id: "app", runner: "vitest" }] });
  repo.write("app.test.mjs", 'throw Error("setup failed")');
  expectVerifyError(strict, "app.test.mjs: setup failed");
  repo.write("app.test.mjs", 'import {it} from "vitest"; it("bad",()=>{throw Error()})');
  verify(strict, 1);
  repo.write("app.test.mjs", 'import {it} from "vitest"; it("ok",()=>{})');
  verify(strict, 0);
});

it.each([
  [2, '{"diagnostics":[{"message":"partial","filename":"a.ts"}]}', 1],
  [0, "broken", 0],
  [0, '{"diagnostics":[{"message":"unexpected"}]}', 0],
  [1, '{"diagnostics":[]}', 2],
  [1, '{"diagnostics":[{}]}', 1],
] as const)("checks Oxlint exit %s against report %s", (code, stdout, legacy) => {
  config({ ...off, lint: true });
  repo.commit();
  repo.write("node_modules/oxlint/package.json", "{}");
  repo.write(
    "node_modules/oxlint/bin/oxlint",
    `console.log(${JSON.stringify(stdout)}); process.exit(${code});`,
  );
  const args = [...ci, "--skip", "lint-scope"];
  expect(run(["verify", ...args]).status).toBe(legacy);
  expectVerifyError([...args, "--strict-checks"], "Oxlint");
});

it("keeps unused Oxlint suppressions advisory in strict CI", () => {
  config({ ...off, lint: true });
  repo.write(".oxlintrc.json", '{"rules":{"no-debugger":"error"}}');
  repo.write("src.ts", "export {}");
  repo.write("oxlint-suppressions.json", '{"src.ts":{"no-debugger":{"count":1}}}');
  repo.commit();
  const lint = verify(strict, 0).checks.find((check) => check.id === "lint");
  expect(lint).toMatchObject({
    status: "passed",
    notes: [expect.stringContaining("1 unused suppression")],
  });
});

it("accepts valid Oxlint reports and emits annotations from the first scan", () => {
  config({ ...off, lint: true });
  repo.write(".oxlintrc.json", '{"rules":{"no-debugger":"error"}}');
  repo.write("src.ts", "export {}");
  repo.commit();
  verify(strict, 0);
  repo.write("src.ts", "debugger;");
  const result = run(["verify", "--ci", "--base", "HEAD^", "--strict-checks", "--format=github"]);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("::error file=src.ts");
});
