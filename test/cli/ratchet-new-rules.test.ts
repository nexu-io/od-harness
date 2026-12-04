// ratchet and new rule IDs: with the harness version unchanged, a change to .oxlintrc.json admits
// a new rule ID only when it turns that rule on, judged from the effective configurations Oxlint
// prints for the base and the change. These use Oxlint's built-in rules, so Oxlint can print the
// configurations without plugins.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runRatchet } from "../../src/cli/ratchet.ts";
import { createRepo, type TempRepo } from "./repo.ts";

let repo: TempRepo;
beforeEach(() => {
  repo = createRepo();
});
afterEach(() => repo.cleanup());

const config = (value: object): string => `${JSON.stringify(value)}\n`;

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
