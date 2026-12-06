// ratchet and new rule IDs: with the harness version unchanged, a change to .oxlintrc.json admits
// a new rule ID only when it turns that rule on, judged from the effective configurations Oxlint
// prints for the base and the change. These use Oxlint's built-in rules, so Oxlint can print the
// configurations without plugins.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { childEnv } from "../../src/cli/child-env.ts";
import { EnvironmentError } from "../../src/cli/git.ts";
import { runRatchet } from "../../src/cli/ratchet.ts";
import { createRepo, type TempRepo } from "./repo.ts";

let repo: TempRepo;
beforeEach(() => {
  repo = createRepo();
});
afterEach(() => repo.cleanup());

const config = (value: object): string => `${JSON.stringify(value)}\n`;
const root = path.resolve(import.meta.dirname, "../..");
const require = createRequire(import.meta.url);
const oxlint = path.join(path.dirname(require.resolve("oxlint/package.json")), "bin/oxlint");
const cli = path.join(root, "src/cli/index.ts");

const correctness = { categories: { correctness: "error" } };
const typeAwareConfig = { ...correctness, extends: [path.join(root, "presets/type-aware.json")] };

/** The base: a suppressions baseline for src/a.ts with one rule, and `lint` as .oxlintrc.json. */
function setup(lint: object): string {
  repo.write("src/a.ts", "a\n");
  repo.write(".oxlintrc.json", config(lint));
  repo.write(
    "package.json",
    JSON.stringify({ devDependencies: { "@opendesignai/harness": "0.1.0" } }),
  );
  repo.write("oxlint-suppressions.json", JSON.stringify({ "src/a.ts": { eqeqeq: { count: 2 } } }));
  return repo.commit("base");
}

/** This change's baseline: the base's entry plus `rule` with `count` in src/a.ts. */
function addRule(rule: string, count = 3): void {
  repo.write(
    "oxlint-suppressions.json",
    JSON.stringify({ "src/a.ts": { eqeqeq: { count: 2 }, [rule]: { count } } }),
  );
}

const EFFECTIVE = "compared the effective configurations (oxlint --print-config)";

function expectRejectedRule(base: string, rule: string): void {
  addRule(rule);
  const result = runRatchet({ cwd: repo.dir, base });
  expect(result.ok).toBe(false);
  expect(result.errors[0]).toContain(`${rule} grew from 0 to 3`);
  expect(result.errors[0]).toContain(`does not turn it on (${EFFECTIVE})`);
}

/** A repo-local Oxlint that records and rejects metadata requests, and prints real configs. */
function failRuleMetadata(): string {
  const requests = path.join(repo.dir, "node_modules/oxlint/rules-request.json");
  repo.write("node_modules/oxlint/package.json", config({ name: "oxlint", type: "commonjs" }));
  repo.write(
    "node_modules/oxlint/bin/oxlint",
    `const { spawnSync } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("--rules")) {
  writeFileSync(${JSON.stringify(requests)}, JSON.stringify(args));
  console.error("fixture rule metadata failure");
  process.exit(1);
}
const result = spawnSync(process.execPath, [${JSON.stringify(oxlint)}, ...args], { stdio: "inherit" });
process.exitCode = result.status ?? 1;
`,
  );
  return requests;
}

describe("od-harness ratchet: new rule IDs with a changed .oxlintrc.json", () => {
  it("rejects a new rule ID when the config change does not turn the rule on", () => {
    const base = setup({});
    repo.write(".oxlintrc.json", config({ ignorePatterns: ["tmp/**"] }));
    addRule("no-console");
    const result = runRatchet({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toContain(
      `oxlint-suppressions.json: no-console grew from 0 to 3 (src/a.ts +3).`,
    );
    expect(result.errors[0]).toContain(
      `A new rule ID enters the baseline only in the change that turns the rule on or upgrades @opendesignai/harness; .oxlintrc.json changed in this change but does not turn it on (${EFFECTIVE}).`,
    );
  });

  it("admits a rule the change turns on, at the top level or in an override", () => {
    const base = setup({});
    repo.write(
      ".oxlintrc.json",
      config({
        rules: { "no-console": "error" },
        overrides: [{ files: ["src/legacy/**"], rules: { "no-alert": "warn" } }],
      }),
    );
    addRule("no-console");
    const top = runRatchet({ cwd: repo.dir, base });
    expect(top).toMatchObject({ ok: true, errors: [] });
    expect(top.notes).toContain(
      `no-console: enters the baseline with 3 (allowed: .oxlintrc.json turns it on in this change (${EFFECTIVE}), which the owner reviews).`,
    );
    addRule("no-alert");
    expect(runRatchet({ cwd: repo.dir, base })).toMatchObject({ ok: true, errors: [] });
  });

  it("admits the rules of a category the change turns on", () => {
    const base = setup({});
    repo.write(".oxlintrc.json", config({ categories: { suspicious: "error" } }));
    addRule("no-extend-native");
    expect(runRatchet({ cwd: repo.dir, base })).toMatchObject({ ok: true, errors: [] });
  });

  it("rejects a rule that was on already, also when the change restates it", () => {
    const base = setup({ categories: { correctness: "error" } });
    repo.write(
      ".oxlintrc.json",
      config({ categories: { correctness: "error" }, rules: { "no-debugger": "error" } }),
    );
    addRule("no-debugger");
    expect(runRatchet({ cwd: repo.dir, base }).errors[0]).toMatch(
      /no-debugger grew from 0 to 3 .*does not turn it on/,
    );
  });

  it("admits the type-aware opt-in with real suppressions and rejects unrelated growth", () => {
    const env = childEnv({
      OXLINT_TSGOLINT_PATH: require.resolve("oxlint-tsgolint/bin/tsgolint.js"),
    });
    const run = (entry: string, ...args: string[]) =>
      spawnSync(process.execPath, [entry, ...args], { cwd: repo.dir, env, encoding: "utf8" });

    const harness = "./node_modules/@opendesignai/harness";
    mkdirSync(path.join(repo.dir, "node_modules/@opendesignai"), { recursive: true });
    symlinkSync(root, path.join(repo.dir, harness), "junction");
    repo.write(".gitignore", "/node_modules/\n");
    repo.write("package.json", config({ devDependencies: { "@opendesignai/harness": "0.1.0" } }));
    repo.write("tsconfig.json", config({ compilerOptions: { strict: true, types: [] } }));
    const source = `export async function probe(task: Promise<boolean>, value: number): Promise<void> {
  debugger;
  Promise.resolve(1);
  if (task) {
    await value;
  }
}
`;
    repo.write("promises.ts", source);
    const baseConfig = {
      extends: [`${harness}/presets/rules/base.json`],
      jsPlugins: [
        { name: "od", specifier: `${harness}/src/plugin/index.ts` },
        { name: "eslint-comments", specifier: `${harness}/src/eslint-comments/index.ts` },
      ],
    };
    repo.write(".oxlintrc.json", config(baseConfig));
    const suppress = () => run(oxlint, "--suppress-all", "promises.ts");
    const initial = suppress();
    expect(initial.status, initial.stderr || initial.stdout).toBe(0);
    repo.commit("adopt base with an existing suppression");

    repo.write(
      ".oxlintrc.json",
      config({
        ...baseConfig,
        extends: [...baseConfig.extends, `${harness}/presets/type-aware.json`],
      }),
    );
    const optedIn = suppress();
    expect(optedIn.status, optedIn.stderr || optedIn.stdout).toBe(0);
    const admitted = run(cli, "ratchet", "--base", "HEAD");
    expect(admitted.status, admitted.stderr || admitted.stdout).toBe(0);
    for (const rule of ["await-thenable", "no-floating-promises", "no-misused-promises"]) {
      expect(admitted.stdout).toContain(`typescript/${rule}: enters the baseline with 1`);
    }

    repo.write("promises.ts", `${source}debugger;\nexport const sparse = [1, , 3];\n`);
    const unrelated = suppress();
    expect(unrelated.status, unrelated.stderr || unrelated.stdout).toBe(0);
    const rejected = run(cli, "ratchet", "--base", "HEAD");
    expect(rejected.status, rejected.stderr || rejected.stdout).toBe(1);
    expect(rejected.stderr).toContain("no-debugger grew from 1 to 2");
    expect(rejected.stderr).toMatch(/no-sparse-arrays grew from 0 to 1 .*does not turn it on/);
  });

  it("rejects a rule the type-aware preset explicitly disables on opt-in", () => {
    const base = setup(correctness);
    repo.write(".oxlintrc.json", config(typeAwareConfig));
    expectRejectedRule(base, "typescript/no-base-to-string");
  });

  it("rejects a category's type-aware rule when the preset is removed", () => {
    const base = setup(typeAwareConfig);
    repo.write(".oxlintrc.json", config(correctness));
    expectRejectedRule(base, "typescript/no-base-to-string");
  });

  it("rejects an explicit type-aware rule while type awareness stays off", () => {
    const rule = "typescript/no-misused-promises";
    const base = setup({ rules: { [rule]: "off" } });
    repo.write(".oxlintrc.json", config({ rules: { [rule]: "error" } }));
    expectRejectedRule(base, rule);
  });

  it("compares rule settings without requesting metadata when type awareness stays on", () => {
    const base = setup(typeAwareConfig);
    const requests = failRuleMetadata();
    const newRule = "typescript/no-unsafe-call";
    repo.write(".oxlintrc.json", config({ ...typeAwareConfig, rules: { [newRule]: "error" } }));

    expectRejectedRule(base, "typescript/no-floating-promises");
    addRule(newRule);
    const admitted = runRatchet({ cwd: repo.dir, base });
    expect(admitted).toMatchObject({ ok: true, errors: [] });
    expect(admitted.notes).toContain(
      `${newRule}: enters the baseline with 3 (allowed: .oxlintrc.json turns it on in this change (${EFFECTIVE}), which the owner reviews).`,
    );
    expect(existsSync(requests)).toBe(false);
  });

  it("throws EnvironmentError and exits with code 2 when the rule metadata command fails", () => {
    const base = setup({});
    failRuleMetadata();
    repo.write(".oxlintrc.json", config({ rules: { "no-console": "error" } }));
    addRule("no-console");

    expect(() => runRatchet({ cwd: repo.dir, base })).toThrow(EnvironmentError);
    const result = spawnSync(process.execPath, [cli, "ratchet", "--base", base], {
      cwd: repo.dir,
      encoding: "utf8",
    });
    expect(result.status, result.stderr || result.stdout).toBe(2);
    expect(result.stderr.trim()).toBe(
      "od-harness ratchet: oxlint --rules --format json failed: fixture rule metadata failure",
    );
  });

  it("admits a rule whose override now covers more files, not one whose override is unchanged", () => {
    const legacy = { files: ["src/legacy/**"], rules: { "no-console": "error" } };
    const base = setup({ overrides: [legacy] });
    repo.write(".oxlintrc.json", config({ overrides: [legacy], ignorePatterns: ["tmp/**"] }));
    addRule("no-console");
    expect(runRatchet({ cwd: repo.dir, base }).ok).toBe(false);
    repo.write(".oxlintrc.json", config({ overrides: [{ ...legacy, files: ["src/**"] }] }));
    expect(runRatchet({ cwd: repo.dir, base })).toMatchObject({ ok: true, errors: [] });
  });

  it("compares the rules written in the files when Oxlint cannot print a configuration", () => {
    // Oxlint cannot load the `od` plugin here: no preset is installed.
    const base = setup({});
    repo.write(".oxlintrc.json", config({ rules: { "od/no-cjk-literal": "error" } }));
    addRule("od/no-cjk-literal");
    const written = runRatchet({ cwd: repo.dir, base });
    expect(written).toMatchObject({ ok: true, errors: [] });
    expect(written.notes.join("\n")).toMatch(
      /od\/no-cjk-literal: enters the baseline with 3 \(allowed: \.oxlintrc\.json turns it on in this change \(compared the rules written in \.oxlintrc\.json, because Oxlint could not print the effective configuration of this change: .*Plugin 'od' not found/,
    );
    addRule("od/no-raw-fetch");
    expect(runRatchet({ cwd: repo.dir, base }).errors[0]).toMatch(
      /od\/no-raw-fetch grew from 0 to 3 .*does not turn it on \(compared the rules written/,
    );
  });

  it("admits any new rule ID in a harness upgrade through a pnpm catalog", () => {
    repo.write("pnpm-workspace.yaml", 'catalog:\n  "@opendesignai/harness": 0.1.0\n');
    setup({});
    repo.write(
      "package.json",
      JSON.stringify({ devDependencies: { "@opendesignai/harness": "catalog:" } }),
    );
    repo.commit("use the catalog");
    const before = repo.git("rev-parse", "HEAD");
    repo.write("pnpm-workspace.yaml", 'catalog:\n  "@opendesignai/harness": 0.2.0\n');
    addRule("no-console");
    const result = runRatchet({ cwd: repo.dir, base: before });
    expect(result).toMatchObject({ ok: true, errors: [] });
    expect(result.notes.join("\n")).toMatch(
      /no-console: enters the baseline with 3 \(allowed: @opendesignai\/harness catalog: \(pnpm-workspace\.yaml: 0\.1\.0\) → catalog: \(pnpm-workspace\.yaml: 0\.2\.0\) in this change/,
    );
  });

  it("admits any new rule ID in a harness upgrade, as before", () => {
    const base = setup({});
    repo.write(
      "package.json",
      JSON.stringify({ devDependencies: { "@opendesignai/harness": "0.2.0" } }),
    );
    repo.write(".oxlintrc.json", config({ ignorePatterns: ["tmp/**"] }));
    addRule("no-console");
    const result = runRatchet({ cwd: repo.dir, base });
    expect(result).toMatchObject({ ok: true, errors: [] });
    expect(result.notes.join("\n")).toMatch(
      /no-console: enters the baseline with 3 \(allowed: @opendesignai\/harness 0\.1\.0 → 0\.2\.0 in this change, which the owner reviews\)/,
    );
  });
});

const harnessManifest = (version: string | null) =>
  config(version === null ? {} : { devDependencies: { "@opendesignai/harness": version } });
const workspaceWithNamedCatalog = (version: string) =>
  `catalog:\n  "@opendesignai/harness": ${version}\ncatalogs:\n  platform:\n    "@opendesignai/harness": 0.1.0\n`;

function upgradeHarness(): void {
  repo.write("package.json", harnessManifest("0.2.0"));
}

describe("od-harness ratchet: growth for existing rule IDs", () => {
  let base: string;
  beforeEach(() => {
    base = setup({ rules: { eqeqeq: "warn" } });
    repo.write("oxlint-suppressions.json", config({ "src/a.ts": { eqeqeq: { count: 3 } } }));
  });

  it("admits growth in a harness upgrade and reports the totals and version change", () => {
    upgradeHarness();
    const result = runRatchet({ cwd: repo.dir, base });
    expect(result).toMatchObject({ ok: true, errors: [] });
    expect(result.notes).toContain(
      "eqeqeq: 2 → 3 (allowed: @opendesignai/harness 0.1.0 → 0.2.0 in this change, which the owner reviews).",
    );
  });

  it.each([
    ["catalog:", "catalog:"],
    ["catalog:default", "catalogs:\n  default:"],
  ])("admits growth when %s upgrades to a higher prerelease", (specifier, key) => {
    repo.write("package.json", harnessManifest(specifier));
    repo.write("pnpm-workspace.yaml", `${key} { "@opendesignai/harness": 0.2.0-alpha.9 }\n`);
    repo.stage("package.json", "pnpm-workspace.yaml");
    repo.git("commit", "-qm", "use a catalog prerelease");
    const catalogBase = repo.git("rev-parse", "HEAD");
    repo.write("pnpm-workspace.yaml", `${key} { "@opendesignai/harness": 0.2.0-alpha.10 }\n`);

    const result = runRatchet({ cwd: repo.dir, base: catalogBase });
    expect(result).toMatchObject({ ok: true, errors: [] });
    expect(result.notes[0]).toContain("0.2.0-alpha.9 → 0.2.0-alpha.10");
  });

  it("rejects growth when an unreferenced catalog changes", () => {
    repo.write("package.json", harnessManifest("catalog:platform"));
    repo.write("pnpm-workspace.yaml", workspaceWithNamedCatalog("0.1.0"));
    repo.stage("package.json", "pnpm-workspace.yaml");
    repo.git("commit", "-qm", "use a named catalog");
    const catalogBase = repo.git("rev-parse", "HEAD");
    repo.write("pnpm-workspace.yaml", workspaceWithNamedCatalog("0.2.0"));

    const result = runRatchet({ cwd: repo.dir, base: catalogBase });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toContain("eqeqeq grew from 2 to 3");
  });

  it.each([
    ["the prerelease is downgraded", "0.2.0-alpha.10", "0.2.0-alpha.9"],
    ["the dependency is removed", "0.1.0", null],
    ["the same version moves to a catalog", "0.1.0", "catalog:"],
    ["the base version is a range", "^0.1.0", "0.2.0"],
    ["the new version is a tag", "0.1.0", "latest"],
    ["the named catalog is missing", "0.1.0", "catalog:missing"],
    [
      "the default catalog is declared twice",
      "0.1.0",
      "catalog:",
      'catalog:\n  "@opendesignai/harness": 0.2.0\ncatalogs:\n  default:\n    "@opendesignai/harness": 0.2.0\n',
    ],
  ])("rejects growth when %s", (_scenario, before, after, workspace?: string) => {
    repo.write("package.json", harnessManifest(before));
    repo.stage("package.json");
    repo.git("commit", "-qm", "pin the base harness version");
    const versionBase = repo.git("rev-parse", "HEAD");
    repo.write("package.json", harnessManifest(after));
    repo.write("pnpm-workspace.yaml", workspace ?? 'catalog:\n  "@opendesignai/harness": 0.1.0\n');

    const result = runRatchet({ cwd: repo.dir, base: versionBase });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toContain("eqeqeq grew from 2 to 3");
  });

  it("rejects growth without a harness upgrade", () => {
    const result = runRatchet({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toContain("eqeqeq grew from 2 to 3 (src/a.ts +1)");
  });

  it("rejects growth when only the lint config changes", () => {
    repo.write(".oxlintrc.json", config({ rules: { eqeqeq: "error" } }));
    const result = runRatchet({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toContain("eqeqeq grew from 2 to 3 (src/a.ts +1)");
  });

  it("rejects suppressions in a new file during a harness upgrade", () => {
    upgradeHarness();
    repo.write("src/b.ts", "b\n");
    repo.write(
      "oxlint-suppressions.json",
      config({ "src/a.ts": { eqeqeq: { count: 3 } }, "src/b.ts": { eqeqeq: { count: 1 } } }),
    );
    const result = runRatchet({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toContain("does not have: src/b.ts (eqeqeq 1)");
  });
});
