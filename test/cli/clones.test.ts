// od-harness clones runs the jscpd binary od-harness depends on, in throwaway repositories.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JSCPD_SETTINGS, runClones } from "../../src/cli/clones.ts";
import { createRepo, type TempRepo } from "./repo.ts";

let repo: TempRepo;
beforeEach(() => {
  repo = createRepo();
});
afterEach(() => repo.cleanup());

/** A function of 16 lines and well over 80 tokens; `name` only changes its first line. */
const block = (name: string): string => `export function ${name}(input: number[]): number {
  let total = 0;
  for (const value of input) {
    if (value > 10) {
      total += value * 2;
    } else if (value < 0) {
      total -= Math.abs(value) + 1;
    } else {
      total += value;
    }
  }
  const scaled = total * 3 + input.length;
  const shifted = scaled - Math.floor(scaled / 7);
  const clamped = Math.min(Math.max(shifted, -1000), 1000);
  return clamped > 100 ? clamped - 100 : clamped;
}
`;

function setup(): string {
  repo.write("src/a.ts", `export const a = 1;\n${block("first")}`);
  repo.write("src/b.ts", `export const b = 2;\n${block("second")}`);
  repo.write("src/other.ts", "export const other = 3;\n");
  return repo.commit("base");
}

describe("od-harness clones", () => {
  it("tolerates the clones the base has", () => {
    const base = setup();
    const result = runClones({ cwd: repo.dir, base });
    expect(result).toMatchObject({ ok: true, errors: [] });
    expect(result.summary).toMatch(/^2 files, 1 clones, 0 new against /);
  });

  it("fails on a clone this change adds, with what, fix and exemption", () => {
    const base = setup();
    repo.write("src/c.ts", `export const c = 4;\n${block("third")}`);
    const result = runClones({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(
      /^A new duplicated fragment \(at least 12 lines and 80 tokens; the 1 clones .* already has are tolerated\):$/,
    );
    expect(result.errors[1]).toMatch(
      /^ {2}src\/(a|b)\.ts:2-\d+ duplicates src\/c\.ts:2-\d+ \(\d+ lines\)$/,
    );
    expect(result.errors[2]).toMatch(/Fix: extract the shared code into one function or module/);
    expect(result.errors[2]).toMatch(
      /Exemption: .*"clones": \{"ignore": \[\.\.\.\]\} in \.harness\/config\.json/,
    );
    expect(result.errors.at(-1)).toMatch(/docs\/clones\.md$/);
  });

  it("fails on a committed clone in a path with a space", () => {
    const base = setup();
    repo.write("src/my copy.ts", `export const c = 4;\n${block("third")}`);
    repo.commit("copy");
    const result = runClones({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    expect(result.errors[1]).toMatch(/src\/my copy\.ts:2-\d+/);
  });

  it("fails on a committed clone in a path with a space when the base has one copy", () => {
    repo.write("src/a.ts", `export const a = 1;\n${block("first")}`);
    repo.write("src/other.ts", "export const other = 3;\n");
    const base = repo.commit("base");
    repo.write("src/my copy.ts", `export const c = 4;\n${block("third")}`);
    repo.commit("copy");
    const result = runClones({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    expect(result.summary).toMatch(/1 new against/);
  });

  it("fails on a committed clone in a file whose earlier added line starts with ++", () => {
    const base = setup();
    repo.write("src/other.ts", `++ counter;\nexport const other = 3;\n${block("again")}`);
    repo.commit("copy");
    const result = runClones({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    expect(result.summary).not.toMatch(/re-paired/);
  });

  it("does not count moved files: renaming a file with three copies only re-pairs them", () => {
    repo.write("src/c.ts", `export const c = 4;\n${block("third")}`);
    const base = setup();
    repo.move("src/a.ts", "src/zz/a.ts");
    repo.commit("move");
    const result = runClones({ cwd: repo.dir, base });
    expect(result).toMatchObject({ ok: true, errors: [] });
  });

  it("counts a clone whose copy is edited in this change", () => {
    const base = setup();
    repo.write(
      "src/b.ts",
      `export const b = 2;\n${block("second").replace("let total = 0;", "let total = 0; // start")}`,
    );
    expect(runClones({ cwd: repo.dir, base }).ok).toBe(false);
  });

  // od-harness has no ignore list of its own: tests, fixtures, generated and vendored code are
  // checked unless .harness/config.json lists them.
  const UNLISTED = [
    "src/c.test.ts",
    "test/helpers.ts",
    "src/generated/api.ts",
    "src/fixtures/data.ts",
    "vendor/lib.ts",
    "src/api.generated.ts",
    "src/__mocks__/api.ts",
    "src/templates/game.ts",
  ];

  it.each(UNLISTED)("fails on a new copy in %s without clones.ignore", (file) => {
    const base = setup();
    repo.write(file, `export const c = 4;\n${block("third")}`);
    const result = runClones({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    expect(result.errors[1]).toContain(`${file}:2-`);
  });

  it("leaves out exactly the globs in clones.ignore", () => {
    const base = setup();
    UNLISTED.forEach((file, i) => repo.write(file, `export const c${i} = 4;\n${block(`f${i}`)}`));
    repo.write(
      ".harness/config.json",
      JSON.stringify({
        clones: {
          ignore: [
            "**/*.test.*",
            "**/test/**",
            "**/generated/**",
            "**/fixtures/**",
            "**/vendor/**",
            "**/*.generated.*",
            "**/__mocks__/**",
          ],
        },
      }),
    );
    const one = runClones({ cwd: repo.dir, base });
    expect(one.ok).toBe(false);
    expect(one.errors[0]).toMatch(/^A new duplicated fragment /);
    expect(one.errors[1]).toContain("src/templates/game.ts:2-");
    repo.write(
      ".harness/config.json",
      JSON.stringify({
        clones: { ignore: ["src/**/*.test.ts", "test/**", "src/**", "vendor/**"] },
      }),
    );
    // Everything is listed now, also src/a.ts and src/b.ts: nothing is left to scan.
    expect(() => runClones({ cwd: repo.dir, base })).toThrow(
      /jscpd scanned no file .*clones\.ignore of \.harness\/config\.json \(od-harness has no ignore list of its own\)/,
    );
    repo.write(
      ".harness/config.json",
      JSON.stringify({
        clones: { ignore: ["**/*.test.*", "test/**", "src/*/**", "vendor/**", "**/*.generated.*"] },
      }),
    );
    expect(runClones({ cwd: repo.dir, base })).toMatchObject({ ok: true, errors: [] });
  });

  it("has no ignore list of its own", () => {
    expect(Object.keys(JSCPD_SETTINGS).sort()).toEqual(["format", "minLines", "minTokens", "mode"]);
  });

  it("fails when the change adds jscpd:ignore comments", () => {
    const base = setup();
    repo.write(
      "src/c.ts",
      `// jscpd:ignore-start\nexport const c = 4;\n${block("third")}// jscpd:ignore-end\n`,
    );
    const result = runClones({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(
      /^This change adds jscpd:ignore-start comments: src\/c\.ts \(1\)\./,
    );
  });

  it("fails when the change moves existing jscpd:ignore comments around a new clone", () => {
    repo.write("src/m.ts", "// jscpd:ignore-start\nexport const m = 1;\n// jscpd:ignore-end\n");
    const base = setup();
    repo.write("src/m.ts", "export const m = 1;\nexport const n = 2;\n");
    repo.write(
      "src/c.ts",
      `// jscpd:ignore-start\nexport const c = 4;\n${block("third")}// jscpd:ignore-end\n`,
    );
    repo.commit("move the markers");
    const result = runClones({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(
      /^This change adds jscpd:ignore-start comments: src\/c\.ts \(1\)\./,
    );
  });

  it("does not take a marker in a string for a comment", () => {
    const base = setup();
    repo.write(
      "src/m.ts",
      'export const start = "// jscpd:ignore-start";\nexport const end = `/* jscpd:ignore-start */`;\n',
    );
    // Read by its file name: as TypeScript, the JSX would be a syntax error.
    repo.write("src/view.tsx", 'export const view = <p>{"// jscpd:ignore-start"}</p>;\n');
    expect(runClones({ cwd: repo.dir, base })).toMatchObject({ ok: true, errors: [] });
  });

  it("checks every line of a file the parser cannot read", () => {
    const base = setup();
    // A syntax error: the parser may then miss comments, so a line that looks like one counts.
    repo.write("src/m.ts", "export const m = ;\n// jscpd:ignore-start\nexport const n = 2;\n");
    const result = runClones({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(
      /^This change adds jscpd:ignore-start comments: src\/m\.ts \(1\)\./,
    );
  });

  it("leaves jscpd:ignore comments alone that the change does not touch", () => {
    repo.write("src/m.ts", "// jscpd:ignore-start\nexport const m = 1;\n// jscpd:ignore-end\n");
    const base = setup();
    repo.write(
      "src/m.ts",
      "// jscpd:ignore-start\nexport const m = 1;\n// jscpd:ignore-end\nexport const n = 2;\n",
    );
    expect(runClones({ cwd: repo.dir, base })).toMatchObject({ ok: true, errors: [] });
  });

  it.each([
    [".gitignore", "src/hidden.ts\n"],
    ["src/.ignore", "hidden.ts\n"],
  ])("fails on a tracked clone that %s excludes", (ignoreFile, rule) => {
    const base = setup();
    repo.write(ignoreFile, rule);
    repo.write("src/hidden.ts", `export const h = 4;\n${block("third")}`);
    repo.stage(ignoreFile);
    repo.git("add", "-f", "src/hidden.ts");
    repo.commit("hide a copy");
    const result = runClones({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    expect(result.errors).toContainEqual(
      expect.stringMatching(
        /^jscpd does not scan these tracked files, because \.gitignore or an \.ignore file excludes them, and this change adds or edits them or the ignore rules: src\/hidden\.ts\. .* Fix: change the rule so it no longer matches them, .*\(`dir\/\*`\), then add `!dir\/file`\. Exemption: .*"clones": \{"ignore"/,
      ),
    );
  });

  it("fails when the change ignores the existing copy of a clone it adds", () => {
    repo.write("src/a.ts", `export const a = 1;\n${block("first")}`);
    repo.write("src/other.ts", "export const other = 3;\n");
    const base = repo.commit("base");
    repo.write(".gitignore", "src/a.ts\n");
    repo.write("src/c.ts", `export const c = 4;\n${block("third")}`);
    repo.commit("ignore the original, then copy it");
    const result = runClones({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(
      /or the ignore rules: src\/a\.ts\. The gate cannot see their clones/,
    );
  });

  it("does not flag an ignored file that clones.ignore exempts", () => {
    const base = setup();
    repo.write(".gitignore", "src/templates/\n");
    repo.write(
      ".harness/config.json",
      JSON.stringify({ clones: { ignore: ["src/templates/**"] } }),
    );
    repo.write("src/templates/game.ts", `export const g = 5;\n${block("fifth")}`);
    repo.stage(".gitignore", ".harness/config.json");
    repo.git("add", "-f", "src/templates/game.ts");
    repo.commit("vendored template");
    expect(runClones({ cwd: repo.dir, base })).toMatchObject({ ok: true, errors: [] });
  });

  it("stops with a usage error when the base commit is missing (shallow clone)", () => {
    setup();
    expect(() =>
      runClones({ cwd: repo.dir, base: "0123456789abcdef0123456789abcdef01234567" }),
    ).toThrow(/cannot resolve base ref .*fetch-depth: 0/);
    expect(() => runClones({ cwd: repo.dir, base: "" })).toThrow(/missing --base/);
  });

  it("stops with an environment error when nothing is scanned", () => {
    repo.write("src/tiny.ts", "export const tiny = 1;\n");
    const base = repo.commit("base");
    expect(() => runClones({ cwd: repo.dir, base })).toThrow(/jscpd scanned no file/);
  });
});
