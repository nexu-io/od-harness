import { describe, expect, it } from "vitest";
import { runUnused } from "../../src/cli/unused.ts";
import { repo } from "./repo-fixture.ts";
import { setup } from "./unused-fixture.ts";

/** A module with a tagged export list that holds a brace in a comment, plus `names`. */
const taggedList = (names: string): string =>
  `const other = 1;\nconst hidden = 2;\n/** @public */\nexport {\n  other, // see {}\n${names}};\n`;

describe("od-harness unused", () => {
  it.each(["@public", "@beta", "@alias"])(
    "fails on a new export tagged %s, which knip does not report",
    (tag) => {
      const base = setup();
      repo.write(
        "src/lib/a.ts",
        `export const used = 1;\nexport const stale = 2;\n/** ${tag} */\nexport const brandNew = 3;\n`,
      );
      repo.commit("tagged export");
      const result = runUnused({ cwd: repo.dir, base });
      expect(result.ok).toBe(false);
      expect(result.errors[0]).toBe(
        `This change adds tags (@public, @beta, @alias) in comments that hide exports from knip, or exports under such a tag: src/lib/a.ts:3 (${tag}). knip never reports an export tagged @public, @beta or @alias, so the tag takes it out of this gate without review. Fix: remove the tag; delete the export if nothing imports it, or import it where it is used. Exemption: an export used where knip cannot see it goes into the knip configuration ("entry", "ignore", "ignoreExportsUsedInFile"), which the owner reviews.`,
      );
    },
  );

  it("fails on a new export placed under an existing tag, and leaves untouched tags alone", () => {
    repo.write("src/api.ts", "/**\n * Published.\n * @public\n */\nexport const api = 1;\n");
    const base = setup();
    repo.write("src/lib/a.ts", "export const used = 1;\nexport const stale = 2;\nconst x = 1;\n");
    expect(runUnused({ cwd: repo.dir, base })).toMatchObject({ ok: true, errors: [] });
    repo.write("src/api.ts", "/**\n * Published.\n * @public\n */\nexport const brandNew = 1;\n");
    const errors = runUnused({ cwd: repo.dir, base }).errors.join("\n");
    expect(errors).toMatch(/or exports under such a tag: src\/api\.ts:1 \(@public\)\./);
  });

  it.each([
    ["a block comment", "/* @public */", 3, "@public"],
    ["a multi-line block comment", "/*\n * Kept for the plugin API.\n * @beta\n */", 3, "@beta"],
    ["a line comment of its own", "  // @alias", 3, "@alias"],
    ["a group of line comments", "// Kept for the plugin API.\n// @public", 4, "@public"],
  ])("fails on a new export tagged in %s, which knip reads too", (_, comment, line, tag) => {
    const base = setup();
    repo.write(
      "src/lib/a.ts",
      `export const used = 1;\nexport const stale = 2;\n${comment}\nexport const brandNew = 3;\n`,
    );
    repo.commit("tagged export");
    const result = runUnused({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(
      new RegExp(`or exports under such a tag: src/lib/a\\.ts:${line} \\(${tag}\\)\\.`),
    );
    // knip does not report the export: the tag is what hides it.
    expect(result.errors.join("\n")).not.toMatch(/brandNew/);
  });

  it.each([
    ["// @public", "// @public"],
    ["/* @public */", "/* @public */"],
    ["/** @public */ and /* note */", "/** @public */\n/* note */"],
  ])("fails on a new export placed under an existing %s", (_, comment) => {
    repo.write("src/api.ts", `${comment}\n`);
    const base = setup();
    repo.write("src/api.ts", `${comment}\nexport const brandNew = 1;\n`);
    repo.commit("export under an existing tag");
    const errors = runUnused({ cwd: repo.dir, base }).errors.join("\n");
    expect(errors).toMatch(/or exports under such a tag: src\/api\.ts:1 \(@public\)\./);
  });

  it.each(["-diff", "binary"])(
    "fails on a new tagged export in a file that .gitattributes marks %s: its lines are read as text",
    (attribute) => {
      const base = setup();
      repo.write(".gitattributes", `src/hidden.ts ${attribute}\n`);
      repo.write("src/hidden.ts", "/** @public */\nexport const hidden = 1;\n");
      repo.write(
        "src/index.ts",
        'import { used } from "./lib/a.ts";\nimport "./hidden.ts";\nconsole.log(used);\n',
      );
      repo.commit("a tagged export git shows as binary");
      const result = runUnused({ cwd: repo.dir, base });
      expect(result.ok).toBe(false);
      expect(result.errors[0]).toMatch(
        /or exports under such a tag: src\/hidden\.ts:1 \(@public\)\./,
      );
    },
  );

  it("fails on a name added to a tagged export list that holds a brace in a comment", () => {
    repo.write("src/api.ts", taggedList(""));
    const base = setup();
    repo.write("src/api.ts", taggedList("  hidden,\n"));
    repo.commit("add a name to the list");
    const errors = runUnused({ cwd: repo.dir, base }).errors.join("\n");
    expect(errors).toMatch(/or exports under such a tag: src\/api\.ts:3 \(@public\)\./);
  });

  it("does not take a line comment after code for a tag: knip reports that export", () => {
    const base = setup();
    repo.write(
      "src/lib/a.ts",
      "export const used = 1;\nexport const stale = 2;\nexport const extra = 3; // @public\n",
    );
    const result = runUnused({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    expect(result.errors).toContain("  src/lib/a.ts:3 extra");
    expect(result.errors.join("\n")).not.toMatch(/under such a tag/);
  });

  it("ignores a tag in a string literal: only comments hide exports", () => {
    const base = setup();
    repo.write("src/sample.ts", 'export const sample = "/** @public */ export const x = 1;";\n');
    repo.write(
      "src/index.ts",
      'import { used } from "./lib/a.ts";\nimport { sample } from "./sample.ts";\nconsole.log(used, sample);\n',
    );
    repo.commit("test data that holds a tag");
    expect(runUnused({ cwd: repo.dir, base })).toMatchObject({ ok: true, errors: [] });
  });

  it("leaves an existing tag alone when the change edits a string ending in /** above it", () => {
    repo.write(
      "src/tools.ts",
      'export const patterns = ["src/generated/**"];\n/**\n * Shared helper.\n * @public\n */\nexport function helper() {\n  return patterns.length;\n}\n',
    );
    const base = setup();
    repo.write(
      "src/tools.ts",
      'export const patterns = ["src/gen/**"];\n/**\n * Shared helper.\n * @public\n */\nexport function helper() {\n  return patterns.length;\n}\n',
    );
    repo.commit("edit the glob only");
    expect(runUnused({ cwd: repo.dir, base })).toMatchObject({ ok: true, errors: [] });
  });

  it("reads a .tsx file as TSX, so a tag next to JSX still fails", () => {
    const base = setup();
    // Read as TypeScript, the JSX before the comment would be a syntax error that hides it.
    repo.write(
      "src/view.tsx",
      "const title = <h1>hi</h1>;\n/** @public */\nexport const View = () => title;\n",
    );
    repo.write(
      "src/index.ts",
      'import { used } from "./lib/a.ts";\nimport "./view.tsx";\nconsole.log(used);\n',
    );
    repo.commit("a tagged component");
    const result = runUnused({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(/or exports under such a tag: src\/view\.tsx:2 \(@public\)\./);
  });

  it("still fails on a tag in a JSDoc comment after another comment on its line", () => {
    const base = setup();
    repo.write("src/hidden.ts", "/* api */ /** @public */\nexport const hidden = 1;\n");
    repo.write(
      "src/index.ts",
      'import { used } from "./lib/a.ts";\nimport "./hidden.ts";\nconsole.log(used);\n',
    );
    repo.commit("a tagged export after a block comment");
    const result = runUnused({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(
      /or exports under such a tag: src\/hidden\.ts:1 \(@public\)\./,
    );
  });
});
