// ratchet and moved files: entries may follow a file to a new path only when git sees the rename
// at 30% similarity over the whole change (`git diff -M30% -l0`), the old path is gone, and the
// moved entry does not grow. Nothing else makes a file a move.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runRatchet } from "../../src/cli/ratchet.ts";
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
/** `count` lines that share nothing with the old modules. */
const unrelated = (count: number): string =>
  Array.from({ length: count }, (_, i) => `export const other${i} = "y${i}";`).join("\n") + "\n";

// The old module: 40 distinct lines, so git recognises a moved copy.
const OLD = Array.from(
  { length: 40 },
  (_, i) => `export const old${i} = localStorage.getItem("${i}");`,
).join("\n");

function setup(): string {
  repo.write("src/game/old.ts", `${OLD}\n`);
  repo.write("src/game/big.ts", lines(900));
  repo.write("src/keep.ts", "k\n");
  repo.write(".oxlintrc.json", "{}\n");
  repo.write(
    "package.json",
    JSON.stringify({ devDependencies: { "@opendesignai/harness": "0.1.0" } }),
  );
  repo.write(
    "oxlint-suppressions.json",
    suppressions({
      "src/game/old.ts": { "od/no-raw-storage": 4 },
      "src/keep.ts": { "od/no-raw-storage": 2 },
    }),
  );
  repo.write(".harness/size-baseline.json", sizeBaseline({ "src/game/big.ts": 900 }));
  return repo.commit("base");
}

/** A module of 40 distinct lines named after `name`, so git recognises a moved copy. */
const moduleSource = (name: string): string =>
  Array.from(
    { length: 40 },
    (_, i) => `export const ${name}${i} = localStorage.getItem("${name}${i}");`,
  ).join("\n") + "\n";

describe("od-harness ratchet: moved files", () => {
  it("accepts entries that follow a rename git sees, in both baselines", () => {
    const base = setup();
    repo.move("src/game", "src/product");
    repo.write(
      "oxlint-suppressions.json",
      suppressions({
        "src/product/old.ts": { "od/no-raw-storage": 4 },
        "src/keep.ts": { "od/no-raw-storage": 2 },
      }),
    );
    repo.write(".harness/size-baseline.json", sizeBaseline({ "src/product/big.ts": 900 }));
    repo.commit("move");
    const result = runRatchet({ cwd: repo.dir, base });
    expect(result).toMatchObject({ ok: true, errors: [] });
    expect(result.notes).toContain(
      "src/product/old.ts: baseline entry moved from src/game/old.ts (git sees the rename): od/no-raw-storage 4",
    );
    expect(result.notes.join("\n")).toMatch(
      /src\/product\/big\.ts: frozen size moved from src\/game\/big\.ts \(git sees the rename\): 900 lines/,
    );
  });

  it("accepts a heavily edited move that git sees at 30% similarity", () => {
    const base = setup();
    repo.remove("src/game/old.ts");
    // 16 of the 40 old lines stay: git pairs the files at 30% similarity, not at its default 50%.
    const kept = OLD.split("\n").slice(0, 16);
    const added = Array.from({ length: 24 }, (_, i) => `export const fresh${i} = read("k${i}");`);
    repo.write("src/product/rewritten.ts", `${[...kept, ...added].join("\n")}\n`);
    repo.write(
      "oxlint-suppressions.json",
      suppressions({
        "src/product/rewritten.ts": { "od/no-raw-storage": 3 },
        "src/keep.ts": { "od/no-raw-storage": 2 },
      }),
    );
    repo.commit("rewrite");
    expect(repo.git("diff", "--name-status", "-M30%", "-l0", base, "--", "src")).toMatch(
      /^R03\d\tsrc\/game\/old\.ts\tsrc\/product\/rewritten\.ts$/m,
    );
    const result = runRatchet({ cwd: repo.dir, base });
    expect(result).toMatchObject({ ok: true, errors: [] });
    expect(result.notes).toContain(
      "src/product/rewritten.ts: baseline entry moved from src/game/old.ts (git sees the rename): od/no-raw-storage 3",
    );
  });

  it("follows edited renames however many files the change has (no rename limit)", () => {
    // Three modules that are moved, renamed and edited: git's exhaustive rename detection, which
    // pairs them, is skipped above diff.renameLimit unless the limit is lifted (-l0).
    const names = ["alpha", "beta", "gamma"];
    for (const name of names) repo.write(`src/old/${name}.ts`, moduleSource(name));
    repo.write(".oxlintrc.json", "{}\n");
    repo.write(
      "package.json",
      JSON.stringify({ devDependencies: { "@opendesignai/harness": "0.1.0" } }),
    );
    const entries = (path: (name: string) => string): string =>
      suppressions(
        Object.fromEntries(names.map((name) => [path(name), { "od/no-raw-storage": 2 }])),
      );
    repo.write(
      "oxlint-suppressions.json",
      entries((name) => `src/old/${name}.ts`),
    );
    const base = repo.commit("base");
    repo.git("config", "diff.renameLimit", "1");
    for (const name of names) {
      repo.remove(`src/old/${name}.ts`);
      repo.write(`src/stores/${name}-store.ts`, `// moved\n${moduleSource(name)}`);
    }
    repo.write(
      "oxlint-suppressions.json",
      entries((name) => `src/stores/${name}-store.ts`),
    );
    repo.commit("move, rename and edit three modules");
    const result = runRatchet({ cwd: repo.dir, base });
    expect(result).toMatchObject({ ok: true, errors: [] });
    for (const name of names) {
      expect(result.notes).toContain(
        `src/stores/${name}-store.ts: baseline entry moved from src/old/${name}.ts (git sees the rename): od/no-raw-storage 2`,
      );
    }
  });

  it("treats a copy whose old file still exists as a new file", () => {
    const base = setup();
    repo.write("src/product/old.ts", `${OLD}\n`);
    repo.write(
      "oxlint-suppressions.json",
      suppressions({
        "src/game/old.ts": { "od/no-raw-storage": 4 },
        "src/product/old.ts": { "od/no-raw-storage": 4 },
        "src/keep.ts": { "od/no-raw-storage": 2 },
      }),
    );
    repo.commit("copy");
    const result = runRatchet({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(
      /does not have: src\/product\/old\.ts \(od\/no-raw-storage 4\)\. New files do not get a baseline/,
    );
  });

  it("rejects a rename whose old path is back in the working tree", () => {
    const base = setup();
    repo.move("src/game/old.ts", "src/product/old.ts");
    // Untracked: git still sees the rename against the base, but the old file is there again.
    repo.write("src/game/old.ts", `${OLD}\n`);
    repo.write(
      "oxlint-suppressions.json",
      suppressions({
        "src/product/old.ts": { "od/no-raw-storage": 4 },
        "src/keep.ts": { "od/no-raw-storage": 2 },
      }),
    );
    const result = runRatchet({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    expect(result.errors.join("\n")).toMatch(
      /src\/product\/old\.ts \(od\/no-raw-storage 4\): moved from src\/game\/old\.ts \(git sees the rename\), but src\/game\/old\.ts still exists, so its debt stays there/,
    );
  });

  it("rejects a moved entry that grows, even when fixes elsewhere keep the total", () => {
    const base = setup();
    repo.move("src/game/old.ts", "src/product/old.ts");
    repo.write(
      "oxlint-suppressions.json",
      suppressions({
        "src/product/old.ts": { "od/no-raw-storage": 6 },
        "src/keep.ts": { "od/no-raw-storage": 0 },
      }),
    );
    repo.commit("move and grow");
    const result = runRatchet({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(
      /src\/product\/old\.ts \(od\/no-raw-storage 6\): moved from src\/game\/old\.ts \(git sees the rename\), but it holds more than src\/game\/old\.ts did at .* \(od\/no-raw-storage 4 → 6\)/,
    );
  });

  it("rejects growth in a renamed file during a harness upgrade", () => {
    const base = setup();
    repo.move("src/game/old.ts", "src/product/old.ts");
    repo.write(
      "package.json",
      JSON.stringify({ devDependencies: { "@opendesignai/harness": "0.2.0" } }),
    );
    repo.write(
      "oxlint-suppressions.json",
      suppressions({
        "src/product/old.ts": { "od/no-raw-storage": 5 },
        "src/keep.ts": { "od/no-raw-storage": 2 },
      }),
    );

    const result = runRatchet({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toMatchObject([
      {
        kind: "new-file-suppressions",
        message: expect.stringMatching(
          /src\/product\/old\.ts .*moved from src\/game\/old\.ts .*holds more than .* \(od\/no-raw-storage 4 → 5\)/,
        ),
      },
    ]);
  });

  it("still fails when a move brings a rule the old file did not have", () => {
    const base = setup();
    repo.move("src/game/old.ts", "src/product/old.ts");
    repo.write(
      "oxlint-suppressions.json",
      suppressions({
        "src/product/old.ts": { "od/no-raw-storage": 4, "od/no-raw-fetch": 1 },
        "src/keep.ts": { "od/no-raw-storage": 2 },
      }),
    );
    repo.commit("move with a new violation");
    const errors = runRatchet({ cwd: repo.dir, base }).errors.join("\n");
    expect(errors).toMatch(/\(od\/no-raw-fetch 0 → 1\)/);
    expect(errors).toMatch(/od\/no-raw-fetch grew from 0 to 1/);
  });

  it("rejects entries for a renamed file that had none at the base", () => {
    repo.write("src/clean.ts", `${OLD.replaceAll("old", "clean")}\n`);
    const base = setup();
    repo.move("src/clean.ts", "src/clean2.ts");
    repo.write(
      "oxlint-suppressions.json",
      suppressions({
        "src/clean2.ts": { "od/no-raw-storage": 1 },
        "src/game/old.ts": { "od/no-raw-storage": 3 },
        "src/keep.ts": { "od/no-raw-storage": 2 },
      }),
    );
    repo.commit("rename a clean file and suppress a new violation in it");
    const result = runRatchet({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(
      /does not have: src\/clean2\.ts \(od\/no-raw-storage 1\): moved from src\/clean\.ts \(git sees the rename\), but src\/clean\.ts has no entry at /,
    );
  });

  it("moves the old entry only to the file git pairs with the old one; a second copy is new", () => {
    const base = setup();
    repo.move("src/game/old.ts", "src/product/old.ts");
    // Half of the old file: git pairs the old file with one new file only, so the other is new.
    repo.write("src/product/copy.ts", `${OLD.split("\n").slice(0, 20).join("\n")}\n`);
    repo.write(
      "oxlint-suppressions.json",
      suppressions({
        "src/product/copy.ts": { "od/no-raw-storage": 2 },
        "src/product/old.ts": { "od/no-raw-storage": 2 },
        "src/keep.ts": { "od/no-raw-storage": 0 },
      }),
    );
    repo.commit("split the debt over two new files");
    const result = runRatchet({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(
      /does not have: src\/product\/copy\.ts \(od\/no-raw-storage 2\)\. New files do not get a baseline/,
    );
    expect(result.notes.join("\n")).toMatch(
      /src\/product\/old\.ts: baseline entry moved from src\/game\/old\.ts \(git sees the rename\)/,
    );
  });

  it("rejects a moved size entry that grows", () => {
    const base = setup();
    repo.move("src/game/big.ts", "src/product/big.ts");
    repo.write(".harness/size-baseline.json", sizeBaseline({ "src/product/big.ts": 950 }));
    repo.commit("move");
    const errors = runRatchet({ cwd: repo.dir, base }).errors.join("\n");
    expect(errors).toMatch(
      /size-baseline\.json: adds src\/product\/big\.ts \(950 lines\), moved from src\/game\/big\.ts \(git sees the rename\), but it holds more than src\/game\/big\.ts did at .* \(900 → 950 lines\)/,
    );
  });

  it("treats an unrelated file in place of a deleted one as new (suppressions)", () => {
    const base = setup();
    repo.remove("src/game/old.ts");
    repo.write(
      "src/feature/new.ts",
      'export const a = localStorage.getItem("token");\nexport const b = localStorage.getItem("user");\n',
    );
    repo.write(
      "oxlint-suppressions.json",
      suppressions({
        "src/feature/new.ts": { "od/no-raw-storage": 4 },
        "src/keep.ts": { "od/no-raw-storage": 2 },
      }),
    );
    repo.commit("replace the old module with an unrelated one");
    const result = runRatchet({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(
      /does not have: src\/feature\/new\.ts \(od\/no-raw-storage 4\)\. New files do not get a baseline.* git sees the rename at 30% similarity or more \(`git diff -M30% -l0 [0-9a-f]+`\)\./,
    );
    expect(result.errors.join("\n")).not.toMatch(/moved from/);
  });

  it("treats an unrelated file in place of a deleted one as new (size baseline)", () => {
    const base = setup();
    repo.remove("src/game/big.ts");
    repo.write("src/feature/huge.ts", unrelated(900));
    repo.write(".harness/size-baseline.json", sizeBaseline({ "src/feature/huge.ts": 900 }));
    repo.commit("replace the big module with an unrelated one");
    const errors = runRatchet({ cwd: repo.dir, base }).errors.join("\n");
    expect(errors).toMatch(
      /size-baseline\.json: adds src\/feature\/huge\.ts \(900 lines\)\. Only files that were over budget/,
    );
  });

  it("rejects a directory move whose files share only their names with the old ones", () => {
    const base = setup();
    repo.remove("src/game/old.ts");
    repo.remove("src/game/big.ts");
    repo.write("src/newgame/old.ts", 'export const z = localStorage.getItem("z");\n');
    repo.write("src/newgame/big.ts", unrelated(900));
    repo.write(
      "oxlint-suppressions.json",
      suppressions({
        "src/newgame/old.ts": { "od/no-raw-storage": 4 },
        "src/keep.ts": { "od/no-raw-storage": 2 },
      }),
    );
    repo.write(".harness/size-baseline.json", sizeBaseline({ "src/newgame/big.ts": 900 }));
    repo.commit("a new directory with the old file names");
    const result = runRatchet({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    const errors = result.errors.join("\n");
    expect(errors).toMatch(/does not have: src\/newgame\/old\.ts \(od\/no-raw-storage 4\)\./);
    expect(errors).toMatch(/size-baseline\.json: adds src\/newgame\/big\.ts \(900 lines\)\./);
  });

  it("accepts a case-only rename", () => {
    const base = setup();
    repo.move("src/game/old.ts", "src/game/Old.ts");
    repo.write(
      "oxlint-suppressions.json",
      suppressions({
        "src/game/Old.ts": { "od/no-raw-storage": 4 },
        "src/keep.ts": { "od/no-raw-storage": 2 },
      }),
    );
    repo.commit("rename");
    expect(runRatchet({ cwd: repo.dir, base })).toMatchObject({ ok: true, errors: [] });
  });

  it("does not move debt onto a file the base already has", () => {
    const base = setup();
    repo.remove("src/game/big.ts");
    repo.write("src/keep.ts", lines(900));
    repo.write(".harness/size-baseline.json", sizeBaseline({ "src/keep.ts": 900 }));
    const errors = runRatchet({ cwd: repo.dir, base }).errors.join("\n");
    expect(errors).toMatch(/size-baseline\.json: adds src\/keep\.ts \(900 lines\)\. Only files/);
  });
});
