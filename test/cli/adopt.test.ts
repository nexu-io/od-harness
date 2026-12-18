import { execFileSync, spawnSync } from "node:child_process";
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
  repo.write("package.json", '{"private":true}');
  repo.commit();
  repo.write(
    "package.json",
    '{"private":true,"devDependencies":{"@opendesignai/harness":"0.8.0-alpha.1"}}',
  );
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
  expect(result.stdout).toContain(
    "Install jscpd@5.4.3 before enabling verify.clones and knip@6.50.0 before enabling verify.unused.",
  );
  expect(result.stdout).not.toContain("od/no-shell-imports-product");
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
          /^nexu-io\/od-harness\/\.github\/workflows\/gates\.yml@[a-f0-9]{40}$/,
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
  repo.commit("CI head");
  const args = ["--ci", "--base", "HEAD^", "--format", "json"];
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
  expect(result.stdout).toContain(
    "Configure shell and product paths for od/no-shell-imports-product in .oxlintrc.json.",
  );
  expect(read("app.ts")).toBe(source);
  expect(JSON.parse(read(baseline))).toEqual({});
});

it("rejects unknown presets before writing", () => {
  const before = repo.git("status", "--porcelain");
  const result = run(["adopt", "--preset", "bogus"]);
  expect(result.status).toBe(2);
  expect(result.stderr).toContain('od-harness: unknown preset "bogus"');
  expect(repo.git("status", "--porcelain")).toBe(before);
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

it("leaves no partial config without lintable files and accepts a different preset on retry", () => {
  repo.remove("app.ts");
  const failed = run(["adopt", "--preset", "product"]);
  expect(failed.status).toBe(2);
  expect(failed.stderr).toContain("Oxlint could not generate oxlint-suppressions.json");
  expect(repo.git("ls-files", "--others", "--exclude-standard")).toBe("");
  repo.write("app.ts", "export const x = process.env.X;\n");
  const retry = run(["adopt"]);
  expect(retry.status, retry.stderr).toBe(0);
  expect(retry.stdout).toContain("Wrote oxlint-suppressions.json (1 violation)\n");
});

it("rolls back the new lint config and reports partial Oxlint output on nonzero exit", () => {
  repo.write("node_modules/oxlint/package.json", '{"name":"oxlint"}');
  repo.write(
    "node_modules/oxlint/bin/oxlint",
    `
    require("node:fs").writeFileSync("oxlint-suppressions.json", "{}");
    process.exit(1);
  `,
  );
  const result = run(["adopt"]);
  expect(result.status).toBe(2);
  expect(result.stderr).toContain(
    "Review the incomplete oxlint-suppressions.json before retrying.",
  );
  expect(files()).toEqual([baseline]);
});

it("keeps a pre-existing config on Oxlint failure", () => {
  expect(run(["adopt"]).status).toBe(0);
  const original = read(lint);
  repo.remove(baseline);
  repo.remove("app.ts");
  expect(run(["adopt"]).status).toBe(2);
  expect(read(lint)).toBe(original);
});

it("requires the harness installation even with an existing baseline", () => {
  repo.remove("node_modules/@opendesignai/harness");
  repo.write(baseline, "{}");
  const result = run(["adopt"]);
  expect(result.status).toBe(2);
  expect(result.stderr).toContain(
    "Install @opendesignai/harness and oxlint in the repository root",
  );
  expect(files()).toEqual([baseline]);
});

function pinnedWorkflow(root: string, sha: string): string {
  const file = ".github/workflows/gates.yml";
  // Refresh both IDs together after verifying the real release pin with full history.
  expect(sha).toBe("57d7153bd83089e8af67b622f34f5c24494f4c09");
  const blob = "d3882e2ff45cc39a47e5631085100b57a8430e0e";
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  const { CI, GITHUB_ACTIONS } = childEnv({});
  let ref = sha;
  if (
    !CI &&
    GITHUB_ACTIONS !== "true" &&
    git("rev-parse", "--is-shallow-repository").trim() === "true"
  ) {
    // Only an absent commit permits fallback. A missing path or git failure must fail.
    const info = execFileSync("git", ["--no-lazy-fetch", "cat-file", "--batch-check"], {
      cwd: root,
      encoding: "utf8",
      input: sha + "\n",
    });
    if (info.trim() === sha + " missing") ref = "HEAD";
  }
  const actual = git("rev-parse", "--verify", `${ref}:${file}`).trim();
  expect(actual, `Fetch the reviewed pin with git fetch origin ${sha} --depth 1`).toBe(blob);
  return git("cat-file", "blob", actual);
}

it.each(["new debt", "stale suppression"])("runs the pinned advisory gates for %s", (scenario) => {
  const root = path.resolve(import.meta.dirname, "../..");

  mkdirSync(path.join(repo.dir, "node_modules/.bin"));
  symlinkSync(path.join(root, "dist/cli.mjs"), path.join(repo.dir, "node_modules/.bin/od-harness"));
  symlinkSync(
    path.join(root, "node_modules/oxlint/bin/oxlint"),
    path.join(repo.dir, "node_modules/.bin/oxlint"),
  );
  expect(run(["adopt"]).status).toBe(0);
  const base = repo.commit();
  const stale = scenario === "stale suppression";
  if (stale) repo.write("app.ts", "export const x = 1;\n");
  else repo.write("new.ts", "export const z = process.env.Z;\n");
  repo.commit();
  const caller = parse(read(workflow)) as {
    jobs: { "harness-advice": { uses: string; with: Record<string, boolean> } };
  };
  const { uses, with: inputs } = caller.jobs["harness-advice"];
  const sha = uses.split("@")[1];
  expect(sha).toMatch(/^[0-9a-f]{40}$/);
  const pinned = pinnedWorkflow(root, sha!);
  const gates = parse(pinned) as {
    on: { workflow_call: { inputs: { advisory: { type: string } } } };
    jobs: { "harness-gates": { steps: { name: string; run?: string }[] } };
  };
  expect(gates.on.workflow_call.inputs.advisory.type).toBe("boolean");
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
      // The individual lint gate handles fileless stale suppressions itself.
      HARNESS_USE_VERIFY: String(!stale && inputs["use-verify"]),
      HARNESS_LINT_SCOPE: "true",
      HARNESS_LINT: "true",
      HARNESS_SIZE: "true",
      HARNESS_RATCHET: "true",
      HARNESS_CLONES: "false",
      HARNESS_UNUSED: "false",
    },
  });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  if (stale) {
    expect(result.stdout).toContain(
      "::warning title=oxlint::There are suppressions that do not occur anymore.",
    );
  } else {
    expect(result.stdout).toContain("::warning file=new.ts,line=1");
    expect(result.stdout).toContain("od/no-process-env");
  }
  expect(result.stdout).not.toContain("::error");
  expect(readFileSync(summary, "utf8")).toContain("### harness-gates (advisory) — Findings");
});

it.each([true, false])(
  "validates type-aware before any write (existing baseline %s)",
  (existing) => {
    if (existing) repo.write(baseline, "{}\n");
    const result = run(["adopt", "--preset", "type-aware"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("oxlint-tsgolint@7.0.2009");
    expect(files().filter(Boolean)).toEqual(existing ? [baseline] : []);
    if (existing) expect(read(baseline)).toBe("{}\n");
    const root = path.resolve(import.meta.dirname, "../..");
    symlinkSync(
      path.join(root, "node_modules/oxlint-tsgolint"),
      path.join(repo.dir, "node_modules/oxlint-tsgolint"),
      "junction",
    );
    repo.write("tsconfig.json", '{"files":["app.ts"]}');
    const retry = run(["adopt", "--preset", "type-aware"]);
    expect(retry.status, retry.stderr).toBe(0);
    if (existing) expect(read(baseline)).toBe("{}\n");
  },
);

it("reports a corrupt backend manifest as an installation error before writes", () => {
  repo.write("node_modules/oxlint-tsgolint/package.json", "{");
  const result = run(["adopt", "--preset", "type-aware"]);
  expect(result.status).toBe(2);
  expect(result.stderr).toMatch(/^od-harness adopt: Install oxlint-tsgolint@7\.0\.2009 .*\n$/);
  expect(files().filter(Boolean)).toEqual([]);
});

it("rejects an incompatible backend and a missing optional preset before writes", () => {
  repo.write(baseline, "{}");
  repo.write(
    "node_modules/oxlint-tsgolint/package.json",
    '{"name":"oxlint-tsgolint","version":"7.0.2008"}',
  );
  expect(run(["adopt", "--preset", "type-aware"]).stderr).toContain("oxlint-tsgolint@7.0.2009");
  repo.remove("node_modules/@opendesignai/harness");
  repo.write("node_modules/@opendesignai/harness/presets/base.json", "{}");
  expect(run(["adopt", "--preset", "product"]).stderr).toContain("product.json");
  expect(files()).toEqual([baseline]);
});

function upgrade() {
  repo.write("package.json", '{"devDependencies":{"@opendesignai/harness":"0.7.0-alpha.4"}}');
  const base = repo.commit();
  repo.write("package.json", '{"devDependencies":{"@opendesignai/harness":"0.8.0-alpha.1"}}');
  return base;
}

it.each(["null", "[]", "false"])(
  "rejects a non-object package.json (%s) before writes",
  (value) => {
    repo.write("package.json", value);
    const result = run(["adopt"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toBe("od-harness adopt: package.json must contain a JSON object\n");
    expect(files().filter(Boolean)).toEqual([]);
  },
);

it("recognizes an upgrade with BOM-prefixed base and working manifests", () => {
  repo.write("package.json", "\uFEFF" + read("package.json"));
  repo.commit();
  repo.write("app.ts", "export const x = 1;");
  const result = run(["adopt"]);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("No baseline created");
  expect(files()).toEqual([workflow, config, lint]);
});

it("leaves an upgraded clean repository baseline-free across retries and passes ratchet", () => {
  const base = upgrade();
  repo.write("app.ts", "export const x = 1;");
  for (let n = 0; n < 2; n++) {
    const result = run(["adopt"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("No baseline");
    expect(files()).toEqual([workflow, config, lint]);
  }
  repo.commit();
  expect(run(["ratchet", "--base", base]).status).toBe(0);
});

it("points to paths and ignore patterns when an upgrade has no files to lint", () => {
  upgrade();
  repo.remove("app.ts");
  const result = run(["adopt"]);
  expect(result.status).toBe(2);
  expect(result.stdout).toContain("No files found to lint");
  expect(result.stderr).toContain("paths and ignore patterns");
  expect(result.stderr).not.toContain("Fix the Oxlint errors");
  expect(files().filter(Boolean)).toEqual([]);
});

it("reports real upgrade debt without freezing it", () => {
  upgrade();
  const result = run(["adopt"]);
  expect(result.status).toBe(2);
  expect(result.stderr).toContain("Fix");
  expect(result.stdout + result.stderr).toContain("no-process-env");
  expect(files().filter(Boolean)).toEqual([]);
});

it("refuses an unavailable base before writing", () => {
  const result = run(["adopt", "--base", "unavailable"]);
  expect(result.status).toBe(2);
  expect(result.stderr).toContain("cannot resolve");
  expect(files().filter(Boolean)).toEqual([]);
});

it("recognizes adoption even after committing the installation on the branch", () => {
  const base = repo.git("rev-parse", "HEAD");
  repo.write("package.json", '{"dependencies":{"@opendesignai/harness":"0.8.0-alpha.1"}}');
  repo.commit();
  expect(run(["adopt", "--base", base]).status).toBe(0);
  expect(read(baseline)).toContain("no-process-env");
  expect(run(["ratchet", "--base", base]).status).toBe(0);
});
