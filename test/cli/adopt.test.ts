import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync } from "node:fs";
import path from "node:path";
import { beforeEach, expect, it } from "vitest";
import { parse } from "yaml";
import { childEnv } from "../../src/cli/child-env.ts";
import { repo } from "./repo-fixture.ts";
import { run, verify } from "./verify-fixture.ts";

const workflow = ".github/workflows/harness-advice.yml";
const config = ".harness/config.json";
const lint = ".oxlintrc.json";
const baseline = "oxlint-suppressions.json";
const read = (file: string): string => readFileSync(path.join(repo.dir, file), "utf8");
const files = (): string[] => repo.git("ls-files", "--others", "--exclude-standard").split("\n");

beforeEach(() => {
  repo.write(".gitignore", "node_modules/\n");
  const scope = path.join(repo.dir, "node_modules/@opendesignai");
  mkdirSync(scope, { recursive: true });
  symlinkSync(path.resolve(import.meta.dirname, "../.."), path.join(scope, "harness"), "junction");
  repo.write("app.ts", "export const x = process.env.X;\nexport const y = process.env.Y;\n");
  repo.commit();
});

it("creates only the advisory caller, configs and real lint debt, then keeps the original counts", () => {
  const args = ["adopt", "--preset", "product", "--preset", "testing"];
  const result = run(args);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toBe("");
  expect(result.stdout).toContain(
    "od-harness adopt: Wrote oxlint-suppressions.json (2 violations)\n",
  );
  expect(result.stdout).toContain("Review unused and blanket disable comments");
  expect(result.stdout).toContain("Review directory exemptions");
  expect(result.stdout).toContain("Skip init --check");
  expect(files()).toEqual([workflow, config, lint, baseline]);
  expect(JSON.parse(read(lint))).toEqual({
    $schema: "./node_modules/oxlint/configuration_schema.json",
    extends: ["base", "product", "testing"].map(
      (name) => `./node_modules/@opendesignai/harness/presets/${name}.json`,
    ),
    ignorePatterns: ["**/node_modules/**", "**/dist/**", "**/build/**", "**/vendor/**"],
  });
  expect(JSON.parse(read(config))).toEqual({
    size: { ignore: [] },
    verify: {
      base: "origin/main",
      lint: true,
      size: true,
      ratchet: true,
      clones: false,
      unused: false,
    },
  });
  expect(parse(read(workflow))).toEqual({
    name: "Harness advice",
    on: { pull_request: null },
    permissions: { contents: "read" },
    jobs: {
      "harness-advice": {
        uses: expect.stringMatching(
          /^nexu-io\/od-harness\/\.github\/workflows\/gates\.yml@79d20e295f4e9a01872560cb72340c6de513ef2b$/,
        ),
        with: { "use-verify": true, advisory: true },
      },
    },
  });
  expect(JSON.parse(read(baseline))).toEqual({ "app.ts": { "od/no-process-env": { count: 2 } } });
  const before = files().map(read);
  repo.write("app.ts", read("app.ts") + "export const z = process.env.Z;\n");
  const again = run(args);
  expect(again.status).toBe(0);
  expect(again.stdout).toContain(
    "od-harness adopt: Kept oxlint-suppressions.json (2 violations)\n",
  );
  expect(again.stdout).not.toContain("Wrote");
  expect(files().map(read)).toEqual(before);
  expect(repo.git("diff", "--cached")).toBe("");
});

it("defaults to base and runs verify without agent configuration or CODEOWNERS", () => {
  repo.write("app.ts", "export const x = 1;\n");
  expect(run(["adopt"]).status).toBe(0);
  expect(JSON.parse(read(lint)).extends).toEqual([
    "./node_modules/@opendesignai/harness/presets/base.json",
  ]);
  expect(JSON.parse(read(baseline))).toEqual({});
  repo.commit();
  const args = ["--ci", "--base", "HEAD", "--format", "json"];
  expect(verify(args, 0).ok).toBe(true);
  repo.write("app.ts", "export const x = process.env.X;\n");
  expect(verify(args, 1).diagnostics).toMatchObject([
    { file: "app.ts", rule: "od/no-process-env", line: 1 },
  ]);
});

it("shows comments Oxlint cannot baseline without editing source", () => {
  const source = "// eslint-disable-next-line no-control-regex\nexport const x = 1;\n";
  repo.write("app.ts", source);
  const result = run(["adopt", "--preset", "platform-boundary"]);
  expect(result.status).toBe(0);
  expect(result.stdout + result.stderr).toContain("Unused eslint-disable directive");
  expect(read("app.ts")).toBe(source);
  expect(JSON.parse(read(baseline))).toEqual({});
});

it("rejects unknown presets before writing", () => {
  const result = run(["adopt", "--preset", "bogus"]);
  expect(result.status).toBe(2);
  expect(result.stderr).toContain('od-harness: unknown preset "bogus"');
  expect(repo.git("status", "--porcelain")).toBe("");
});

it.each([config, lint, workflow])(
  "does not overwrite %s or partially adopt on a conflict",
  (file) => {
    repo.write(file, "custom\n");
    const result = run(["adopt"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(
      `od-harness adopt: ${file} already exists with different content. Nothing written.`,
    );
    expect(files()).toEqual([file]);
    expect(read(file)).toBe("custom\n");
  },
);

it("runs the reusable gate with the generated inputs and warns on new debt", () => {
  const root = path.resolve(import.meta.dirname, "../..");
  repo.write("package.json", '{"private":true}\n');
  mkdirSync(path.join(repo.dir, "node_modules/.bin"));
  symlinkSync(path.join(root, "dist/cli.mjs"), path.join(repo.dir, "node_modules/.bin/od-harness"));
  expect(run(["adopt"]).status).toBe(0);
  const base = repo.commit();
  repo.write("new.ts", "export const z = process.env.Z;\n");
  repo.commit();
  const caller = parse(read(workflow)) as {
    jobs: { "harness-advice": { with: Record<string, boolean> } };
  };
  const inputs = caller.jobs["harness-advice"].with;
  const gates = parse(readFileSync(path.join(root, ".github/workflows/gates.yml"), "utf8")) as {
    jobs: { "harness-gates": { steps: { name: string; run?: string }[] } };
  };
  const step = gates.jobs["harness-gates"].steps.find(({ name }) => name === "Run gates");
  if (!step?.run) throw new Error("Missing Run gates script");
  const summary = path.join(repo.dir, ".git/summary");
  const { PATH, HOME, TMPDIR } = childEnv({});
  const result = spawnSync("bash", ["-eo", "pipefail", "-c", step.run], {
    cwd: repo.dir,
    encoding: "utf8",
    // The outer CI job sets HARNESS_COMMANDS for this repository. Use only the
    // generated caller's inputs and the environment needed to launch pnpm.
    env: {
      PATH,
      HOME,
      TMPDIR,
      OD_HARNESS_NO_SLOT: "1",
      HARNESS_COMMANDS: "",
      GITHUB_ACTIONS: "true",
      GITHUB_STEP_SUMMARY: summary,
      MANAGER: "pnpm",
      HARNESS_BASE_REF: base,
      HARNESS_ADVISORY: String(inputs.advisory),
      HARNESS_USE_VERIFY: String(inputs["use-verify"]),
      HARNESS_LINT_SCOPE: "true",
      HARNESS_LINT: "true",
      HARNESS_SIZE: "true",
      HARNESS_RATCHET: "true",
      HARNESS_CLONES: "false",
      HARNESS_UNUSED: "false",
    },
  });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain("::warning file=new.ts,line=1");
  expect(result.stdout).toContain("od/no-process-env");
  expect(result.stdout).not.toContain("::error");
  expect(readFileSync(summary, "utf8")).toContain("### harness-gates (advisory) — Findings");
});
