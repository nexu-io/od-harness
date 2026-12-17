import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { childEnv } from "../../src/cli/child-env.ts";
import type { VerifyReport } from "../../src/cli/report.ts";
import { verifyBase } from "../../src/cli/verify-config.ts";
import { repo } from "./repo-fixture.ts";
import { cli, config, expectVerifyError, run, verify } from "./verify-fixture.ts";

const oxlintBin = fileURLToPath(new URL("../../node_modules/.bin/oxlint", import.meta.url));

function annotations(output: string): string[] {
  return output.split("\n").filter((line) => /^::\w+ /.test(line));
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
  repo.commit("CI head");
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
  repo.commit("CI head");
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
  const expected = [scope.stderr, oxlint.stdout, size.stderr, ratchet.stderr]
    .flatMap(annotations)
    .map((line) =>
      line === "::error title=oxlint::There are suppressions that do not occur anymore."
        ? "::warning title=oxlint::Warning: Baseline slack remains. Run `od-harness baseline refresh` in a clean working tree and review the diff."
        : line,
    );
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

it("uses the resolved commit in CI ratchet guidance for working-tree changes", () => {
  config({ lint: false, size: false });
  repo.write("src/lint.ts", 'console.log("example");\n');
  repo.write("oxlint-suppressions.json", '{"src/lint.ts":{"no-console":{"count":1}}}');
  const base = repo.commit();
  repo.commit("CI head");
  repo.write("oxlint-suppressions.json", '{"src/lint.ts":{"no-console":{"count":2}}}');

  const report = verify(["--ci", "--base", "HEAD^", "--json"], 1);
  expect(report.base).toBe(base);
  expect(report.diagnostics).toEqual([
    expect.objectContaining({
      kind: "suppression-growth",
      fix: expect.stringContaining(`restore oxlint-suppressions.json from ${base},`),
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
  repo.commit("CI head");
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

it("uses the shared ancestor of divergent tips in CI and locally", () => {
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
  expect(size.status, size.stderr || size.stdout).toBe(0);
  expect(JSON.parse(size.stdout).base).toBe(ancestor);
  const ci = verify(["--ci", "--base", base, "--json"], 0);
  expect(ci.base).toBe(ancestor);
  expect(ci.changedFiles).toEqual(["src/topic.ts"]);
  expect(ci.diagnostics).toEqual([]);
  expect(verify(["--base", base, "--json"], 0).base).toBe(ancestor);
  expect(verify(["--quick", "--base", base, "--json"], 0).base).toBe(ancestor);
});
