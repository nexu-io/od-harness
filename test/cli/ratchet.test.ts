import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runRatchet } from "../../src/cli/ratchet.ts";
import { runSize } from "../../src/cli/size.ts";
import { createRepo, lines, type TempRepo } from "./repo.ts";

let repo: TempRepo;
beforeEach(() => {
  repo = createRepo();
});
afterEach(() => repo.cleanup());

const suppressions = (entries: Record<string, Record<string, number>>): string =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(entries).map(([file, rules]) => [
        file,
        Object.fromEntries(Object.entries(rules).map(([rule, count]) => [rule, { count }])),
      ]),
    ),
  );
const sizeBaseline = (files: Record<string, number>): string => JSON.stringify({ files });

function setupBase(): string {
  repo.write("src/a.ts", "a\n");
  repo.write("src/b.ts", "b\n");
  repo.write(".oxlintrc.json", "{}\n");
  repo.write(
    "package.json",
    JSON.stringify({ devDependencies: { "@opendesignai/harness": "0.1.0" } }),
  );
  repo.write(
    "oxlint-suppressions.json",
    suppressions({
      "src/a.ts": { "od/no-raw-storage": 3, "od/no-raw-fetch": 1 },
      "src/b.ts": { "od/no-raw-storage": 2 },
    }),
  );
  repo.write(".harness/size-baseline.json", sizeBaseline({ "src/a.ts": 900, "src/b.ts": 1000 }));
  return repo.commit("base");
}

describe("od-harness ratchet", () => {
  it("passes when nothing changed", () => {
    const base = setupBase();
    expect(runRatchet({ cwd: repo.dir, base })).toMatchObject({ ok: true, errors: [] });
  });

  it("passes and reports when baselines shrink", () => {
    const base = setupBase();
    repo.write(
      "oxlint-suppressions.json",
      suppressions({
        "src/a.ts": { "od/no-raw-storage": 1 },
        "src/b.ts": { "od/no-raw-storage": 2 },
      }),
    );
    repo.write(".harness/size-baseline.json", sizeBaseline({ "src/a.ts": 850 }));
    const result = runRatchet({ cwd: repo.dir, base });
    expect(result.ok).toBe(true);
    expect(result.notes).toContain("od/no-raw-storage: 5 → 3");
    expect(result.notes).toContain("src/a.ts: size baseline 900 → 850");
  });

  it("fails when a rule's total grows and names the files", () => {
    const base = setupBase();
    repo.write(
      "oxlint-suppressions.json",
      suppressions({
        "src/a.ts": { "od/no-raw-storage": 3, "od/no-raw-fetch": 1 },
        "src/b.ts": { "od/no-raw-storage": 4 },
      }),
    );
    const result = runRatchet({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(/od\/no-raw-storage grew from 5 to 7 \(src\/b\.ts \+2\)/);
    expect(result.errors[0]).toMatch(/--prune-suppressions/);
  });

  it("allows moving debt between files when the rule total does not grow", () => {
    const base = setupBase();
    repo.write(
      "oxlint-suppressions.json",
      suppressions({
        "src/a.ts": { "od/no-raw-storage": 1, "od/no-raw-fetch": 1 },
        "src/b.ts": { "od/no-raw-storage": 4 },
      }),
    );
    expect(runRatchet({ cwd: repo.dir, base }).ok).toBe(true);
  });

  it("fails when a new file enters the baseline, even if fixed debt keeps the total down", () => {
    repo.write("src/a.ts", "a\n");
    repo.write(
      "oxlint-suppressions.json",
      suppressions({ "src/a.ts": { "od/no-raw-storage": 5 } }),
    );
    const base = repo.commit("base");
    repo.write("src/b.ts", "b\n");
    repo.write(
      "oxlint-suppressions.json",
      suppressions({ "src/b.ts": { "od/no-raw-storage": 5 } }),
    );
    const result = runRatchet({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(
      /^oxlint-suppressions\.json: suppresses violations in a file that .* does not have: src\/b\.ts \(od\/no-raw-storage 5\)\. New files do not get a baseline/,
    );
    expect(result.errors[0]).toMatch(/od-harness baseline move/);
  });

  it("fails when a moved file keeps its debt under the new path", () => {
    const base = setupBase();
    repo.remove("src/b.ts");
    repo.write("src/moved/b.ts", "b\n");
    repo.write(
      "oxlint-suppressions.json",
      suppressions({
        "src/a.ts": { "od/no-raw-storage": 3, "od/no-raw-fetch": 1 },
        "src/moved/b.ts": { "od/no-raw-storage": 2 },
      }),
    );
    expect(runRatchet({ cwd: repo.dir, base }).errors[0]).toMatch(
      /in a file that .* does not have: src\/moved\/b\.ts/,
    );
  });

  it("keeps new files out even when a new rule ID is allowed in", () => {
    const base = setupBase();
    repo.write("src/c.ts", "c\n");
    repo.write(".oxlintrc.json", '{ "rules": { "od/no-cjk-literal": "error" } }\n');
    repo.write(
      "oxlint-suppressions.json",
      suppressions({
        "src/a.ts": { "od/no-raw-storage": 3, "od/no-raw-fetch": 1, "od/no-cjk-literal": 2 },
        "src/b.ts": { "od/no-raw-storage": 2 },
        "src/c.ts": { "od/no-cjk-literal": 4 },
      }),
    );
    const result = runRatchet({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    expect(result.errors).toHaveLength(2);
    expect(result.errors[0]).toMatch(/does not have: src\/c\.ts \(od\/no-cjk-literal 4\)/);
    expect(result.notes.join("\n")).toMatch(/od\/no-cjk-literal: enters the baseline with 6/);
  });

  it("fails on a new rule unless the lint config or harness version changed", () => {
    const base = setupBase();
    repo.write(
      "oxlint-suppressions.json",
      suppressions({
        "src/a.ts": { "od/no-raw-storage": 3, "od/no-raw-fetch": 1, "od/no-cjk-literal": 9 },
        "src/b.ts": { "od/no-raw-storage": 2 },
      }),
    );
    expect(runRatchet({ cwd: repo.dir, base }).errors[0]).toMatch(
      /od\/no-cjk-literal grew from 0 to 9/,
    );
    repo.write(".oxlintrc.json", '{ "rules": { "od/no-cjk-literal": "error" } }\n');
    const withConfig = runRatchet({ cwd: repo.dir, base });
    expect(withConfig.ok).toBe(true);
    expect(withConfig.notes.join("\n")).toMatch(/od\/no-cjk-literal: enters the baseline with 9/);
    repo.write(".oxlintrc.json", "{}\n");
    repo.write(
      "package.json",
      JSON.stringify({ devDependencies: { "@opendesignai/harness": "0.2.0" } }),
    );
    expect(runRatchet({ cwd: repo.dir, base }).ok).toBe(true);
  });

  it("fails when baselines still list deleted files", () => {
    const base = setupBase();
    repo.remove("src/b.ts");
    const result = runRatchet({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    expect(result.errors.join("\n")).toMatch(/oxlint-suppressions\.json: still lists src\/b\.ts/);
    expect(result.errors.join("\n")).toMatch(/size-baseline\.json: still lists src\/b\.ts/);
  });

  it("fails when the size baseline is loosened or gains entries", () => {
    const base = setupBase();
    repo.write("src/c.ts", "c\n");
    repo.write(
      ".harness/size-baseline.json",
      sizeBaseline({ "src/a.ts": 950, "src/b.ts": 1000, "src/c.ts": 900 }),
    );
    const errors = runRatchet({ cwd: repo.dir, base }).errors.join("\n");
    expect(errors).toMatch(/raises src\/a\.ts from 900 to 950/);
    expect(errors).toMatch(/adds src\/c\.ts \(900 lines\)/);
  });

  it("accepts new baselines in the adoption change that adds the harness, still checking stale entries", () => {
    repo.write("src/a.ts", "a\n");
    const base = repo.commit("before adoption");
    repo.write(
      "package.json",
      JSON.stringify({ devDependencies: { "@opendesignai/harness": "0.1.0" } }),
    );
    repo.write(
      "oxlint-suppressions.json",
      suppressions({ "src/a.ts": { "od/no-raw-storage": 3 } }),
    );
    repo.write(".harness/size-baseline.json", sizeBaseline({ "src/gone.ts": 900 }));
    const result = runRatchet({ cwd: repo.dir, base });
    expect(result.notes.join("\n")).toMatch(
      /oxlint-suppressions\.json: absent at .*; adoption change \(@opendesignai\/harness \(none\) → 0\.1\.0\)/,
    );
    expect(result.errors.join("\n")).toMatch(/still lists src\/gone\.ts/);
    repo.write(".harness/size-baseline.json", sizeBaseline({ "src/a.ts": 900 }));
    expect(runRatchet({ cwd: repo.dir, base })).toMatchObject({ ok: true, errors: [] });
  });

  it("keeps files added in the adoption change out of both baselines", () => {
    repo.write("src/a.ts", "a\n");
    const base = repo.commit("before adoption");
    repo.write(
      "package.json",
      JSON.stringify({ devDependencies: { "@opendesignai/harness": "0.1.0" } }),
    );
    repo.write("src/new.ts", lines(900));
    repo.write(
      "oxlint-suppressions.json",
      suppressions({
        "src/a.ts": { "od/no-raw-storage": 3 },
        "src/new.ts": { "od/no-raw-fetch": 1 },
      }),
    );
    repo.write(".harness/size-baseline.json", sizeBaseline({ "src/new.ts": 900 }));
    const errors = runRatchet({ cwd: repo.dir, base }).errors.join("\n");
    expect(errors).toMatch(/does not have: src\/new\.ts \(od\/no-raw-fetch 1\)/);
    expect(errors).toMatch(/size-baseline\.json: freezes src\/new\.ts \(900 lines\)/);
  });

  describe("a repository without baselines (adopted with zero debt)", () => {
    function setupZeroBaseline(): string {
      repo.write("src/a.ts", "a\n");
      repo.write(".oxlintrc.json", "{}\n");
      repo.write(
        "package.json",
        JSON.stringify({ devDependencies: { "@opendesignai/harness": "0.1.0" } }),
      );
      return repo.commit("adopted, no baselines");
    }

    it("fails when a change creates oxlint-suppressions.json", () => {
      const base = setupZeroBaseline();
      repo.write(
        "oxlint-suppressions.json",
        suppressions({ "src/a.ts": { "od/no-raw-storage": 7 } }),
      );
      const result = runRatchet({ cwd: repo.dir, base });
      expect(result.ok).toBe(false);
      expect(result.errors[0]).toMatch(
        /^oxlint-suppressions\.json is new in this change, but .* has no such file\. A baseline may only be introduced by the adoption change, which adds @opendesignai\/harness to package\.json\./,
      );
      expect(result.errors[0]).toMatch(/already depends on it \(0\.1\.0\)/);
      expect(result.errors[0]).toMatch(/Never run `oxlint --suppress-all`/);
    });

    it("fails when a change to the lint config creates a baseline file", () => {
      const base = setupZeroBaseline();
      repo.write(".oxlintrc.json", '{ "ignorePatterns": ["tmp/**"] }\n');
      repo.write(
        "oxlint-suppressions.json",
        suppressions({ "src/a.ts": { "od/no-raw-storage": 7 } }),
      );
      const result = runRatchet({ cwd: repo.dir, base });
      expect(result.ok).toBe(false);
      expect(result.errors[0]).toMatch(/^oxlint-suppressions\.json is new in this change/);
      expect(result.errors[0]).toMatch(/also not when it upgrades .* or changes \.oxlintrc\.json/);
    });

    it("fails when a harness upgrade creates baseline files, and says to fix the violations in it", () => {
      const base = setupZeroBaseline();
      repo.write("src/big.ts", lines(1200));
      repo.write(
        "package.json",
        JSON.stringify({ devDependencies: { "@opendesignai/harness": "0.2.0" } }),
      );
      repo.write(
        "oxlint-suppressions.json",
        suppressions({ "src/a.ts": { "od/no-raw-storage": 7 } }),
      );
      repo.write(".harness/size-baseline.json", sizeBaseline({ "src/a.ts": 900 }));
      const result = runRatchet({ cwd: repo.dir, base });
      expect(result.ok).toBe(false);
      expect(result.errors).toHaveLength(3);
      expect(result.errors[0]).toMatch(/^oxlint-suppressions\.json is new in this change/);
      expect(result.errors[1]).toMatch(/^\.harness\/size-baseline\.json is new in this change/);
      for (const error of result.errors.slice(0, 2)) {
        expect(error).toMatch(/already depends on it \(0\.1\.0\)/);
        expect(error).toMatch(
          /Violations that an upgrade or a config change brings are fixed in that change, not frozen\./,
        );
      }
      expect(result.notes.join("\n")).not.toMatch(/adoption change/);
    });

    it("fails when a change creates the size baseline (size --init)", () => {
      const base = setupZeroBaseline();
      repo.write("src/big.ts", lines(1200));
      expect(runSize({ cwd: repo.dir }).ok).toBe(false);
      expect(runSize({ cwd: repo.dir, init: true }).ok).toBe(true);
      expect(runSize({ cwd: repo.dir }).ok).toBe(true);
      const result = runRatchet({ cwd: repo.dir, base });
      expect(result.ok).toBe(false);
      expect(result.errors[0]).toMatch(/^\.harness\/size-baseline\.json is new in this change/);
      expect(result.errors[0]).toMatch(/Never run `od-harness size --init`/);
      // One error for the rejected file, not another one per frozen file (then the docs link).
      expect(result.errors).toHaveLength(2);
      expect(result.errors[1]).toMatch(/^See https:\/\//);
    });

    it("reports a rejected new suppressions file once, also when it lists new files", () => {
      const base = setupZeroBaseline();
      repo.write("src/new.ts", "n\n");
      repo.write(
        "oxlint-suppressions.json",
        suppressions({
          "src/a.ts": { "od/no-raw-storage": 2 },
          "src/new.ts": { "od/no-raw-fetch": 1 },
        }),
      );
      const result = runRatchet({ cwd: repo.dir, base });
      expect(result.ok).toBe(false);
      expect(result.errors).toHaveLength(2);
      expect(result.errors[0]).toMatch(/^oxlint-suppressions\.json is new in this change/);
    });

    it("passes when the harness dependency is added in the same change, with an adoption note", () => {
      repo.write("src/a.ts", "a\n");
      const base = repo.commit("before the harness");
      repo.write(
        "package.json",
        JSON.stringify({ devDependencies: { "@opendesignai/harness": "0.1.0" } }),
      );
      repo.write(
        "oxlint-suppressions.json",
        suppressions({ "src/a.ts": { "od/no-raw-storage": 7 } }),
      );
      const result = runRatchet({ cwd: repo.dir, base });
      expect(result).toMatchObject({ ok: true, errors: [] });
      expect(result.notes.join("\n")).toMatch(/adoption change/);
    });

    it("counts a harness added to dependencies through a catalog as the adoption change", () => {
      repo.write("src/a.ts", "a\n");
      repo.write("package.json", JSON.stringify({ dependencies: { react: "19.0.0" } }));
      const base = repo.commit("before the harness");
      repo.write(
        "package.json",
        JSON.stringify({ dependencies: { react: "19.0.0", "@opendesignai/harness": "catalog:" } }),
      );
      repo.write(
        "oxlint-suppressions.json",
        suppressions({ "src/a.ts": { "od/no-raw-storage": 7 } }),
      );
      const result = runRatchet({ cwd: repo.dir, base });
      expect(result).toMatchObject({ ok: true, errors: [] });
      expect(result.notes.join("\n")).toMatch(
        /adoption change \(@opendesignai\/harness \(none\) → catalog:\)/,
      );
    });

    it("fails when neither the base nor the change depends on the harness", () => {
      repo.write("src/a.ts", "a\n");
      repo.write(".oxlintrc.json", "{}\n");
      const base = repo.commit("no harness");
      repo.write(".oxlintrc.json", '{ "ignorePatterns": ["tmp/**"] }\n');
      repo.write(
        "oxlint-suppressions.json",
        suppressions({ "src/a.ts": { "od/no-raw-storage": 7 } }),
      );
      const result = runRatchet({ cwd: repo.dir, base });
      expect(result.ok).toBe(false);
      expect(result.errors[0]).toMatch(/to package\.json\. This change does not add it\./);
    });
  });

  it("lets an upgrade add new rule IDs to an existing baseline, but not create a missing one", () => {
    repo.write("src/a.ts", "a\n");
    repo.write("src/big.ts", lines(1200));
    repo.write(".oxlintrc.json", "{}\n");
    repo.write(
      "package.json",
      JSON.stringify({ devDependencies: { "@opendesignai/harness": "0.1.0" } }),
    );
    repo.write(
      "oxlint-suppressions.json",
      suppressions({ "src/a.ts": { "od/no-raw-storage": 2 } }),
    );
    const base = repo.commit("adopted with a suppressions baseline only");
    repo.write(
      "package.json",
      JSON.stringify({ devDependencies: { "@opendesignai/harness": "0.2.0" } }),
    );
    repo.write(
      "oxlint-suppressions.json",
      suppressions({ "src/a.ts": { "od/no-raw-storage": 2, "od/no-cjk-literal": 4 } }),
    );
    const upgrade = runRatchet({ cwd: repo.dir, base });
    expect(upgrade).toMatchObject({ ok: true, errors: [] });
    expect(upgrade.notes.join("\n")).toMatch(
      /od\/no-cjk-literal: enters the baseline with 4 \(allowed: @opendesignai\/harness 0\.1\.0 → 0\.2\.0/,
    );
    repo.write(".harness/size-baseline.json", sizeBaseline({ "src/big.ts": 1200 }));
    const withSize = runRatchet({ cwd: repo.dir, base });
    expect(withSize.ok).toBe(false);
    expect(withSize.errors[0]).toMatch(/^\.harness\/size-baseline\.json is new in this change/);
  });

  it("reads the base relative to the working directory (gates.yml working-directory)", () => {
    repo.write("app/src/a.ts", "a\n");
    repo.write("app/.oxlintrc.json", "{}\n");
    repo.write(
      "app/package.json",
      JSON.stringify({ devDependencies: { "@opendesignai/harness": "0.1.0" } }),
    );
    repo.write(
      "app/oxlint-suppressions.json",
      suppressions({ "src/a.ts": { "od/no-raw-storage": 2 } }),
    );
    const base = repo.commit("base");
    const cwd = path.join(repo.dir, "app");
    expect(runRatchet({ cwd, base })).toMatchObject({ ok: true, errors: [] });
    repo.write(
      "app/oxlint-suppressions.json",
      suppressions({ "src/a.ts": { "od/no-raw-storage": 3 } }),
    );
    expect(runRatchet({ cwd, base }).errors[0]).toMatch(/od\/no-raw-storage grew from 2 to 3/);
  });

  it("rejects an unknown base ref with a usage error", () => {
    setupBase();
    expect(() => runRatchet({ cwd: repo.dir, base: "no-such-ref" })).toThrow(
      /cannot resolve base ref/,
    );
  });
});
