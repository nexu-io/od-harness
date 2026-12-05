// od-harness unused runs the knip version od-harness depends on, in throwaway repositories.
import { cpSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { taggedDeclarations } from "../../src/cli/hiding.ts";
import {
  type Finding,
  KNIP_CONFIGS,
  addedFindings,
  followRenames,
  runUnused,
} from "../../src/cli/unused.ts";
import { createRepo, type TempRepo } from "./repo.ts";

let repo: TempRepo;
beforeEach(() => {
  repo = createRepo();
});
afterEach(() => repo.cleanup());

function setup(): string {
  repo.write(
    "package.json",
    JSON.stringify({
      name: "app",
      private: true,
      type: "module",
      main: "src/index.ts",
      dependencies: { "left-pad": "1.3.0" },
    }),
  );
  repo.write("src/index.ts", 'import { used } from "./lib/a.ts";\nconsole.log(used);\n');
  repo.write("src/lib/a.ts", "export const used = 1;\nexport const stale = 2;\n");
  repo.write("src/orphan.ts", "export const orphan = 1;\n");
  return repo.commit("base");
}

/** A module with a tagged export list that holds a brace in a comment, plus `names`. */
const taggedList = (names: string): string =>
  `const other = 1;\nconst hidden = 2;\n/** @public */\nexport {\n  other, // see {}\n${names}};\n`;

/** A package in the repository's node_modules. */
const pkg = (name: string, extra = ""): void =>
  repo.write(
    `node_modules/${name}/package.json`,
    `{"name":"${name}","version":"1.0.0","type":"module","main":"index.js"${extra}}`,
  );

/** The version of oxc-parser that `from` resolves. */
const parserVersion = (from: string): string =>
  (createRequire(from)("oxc-parser/package.json") as { version: string }).version;

// U8 of the review: knip loads vite.config.ts at the base, which imports fake-plugin; a change
// that drops the plugin leaves the working tree's node_modules without it.
function setupPlugin(): string {
  repo.write(".gitignore", "node_modules/\n");
  pkg("vite");
  repo.write("node_modules/vite/index.js", "export const defineConfig = (c) => c;\n");
  pkg("fake-plugin");
  repo.write("node_modules/fake-plugin/index.js", 'export default () => ({ name: "fake" });\n');
  repo.write(
    "package.json",
    JSON.stringify({
      name: "app",
      private: true,
      type: "module",
      main: "src/index.ts",
      devDependencies: { vite: "1.0.0", "fake-plugin": "1.0.0" },
    }),
  );
  repo.write(
    "vite.config.ts",
    'import { defineConfig } from "vite";\nimport fake from "fake-plugin";\nexport default defineConfig({ plugins: [fake()] });\n',
  );
  repo.write("src/index.ts", "console.log(1);\n");
  const base = repo.commit("base");
  repo.write(
    "package.json",
    JSON.stringify({
      name: "app",
      private: true,
      type: "module",
      main: "src/index.ts",
      devDependencies: { vite: "1.0.0" },
    }),
  );
  repo.write(
    "vite.config.ts",
    'import { defineConfig } from "vite";\nexport default defineConfig({});\n',
  );
  rmSync(path.join(repo.dir, "node_modules/fake-plugin"), { recursive: true });
  repo.commit("drop the plugin");
  return base;
}

describe("od-harness unused", () => {
  it("tolerates what the base already has, and leaves the installed node_modules alone", () => {
    const base = setup();
    repo.write(".gitignore", "node_modules/\n");
    repo.write("node_modules/left-pad/package.json", '{"name":"left-pad","version":"1.3.0"}');
    repo.write("node_modules/left-pad/index.js", "module.exports = () => '';\n");
    const result = runUnused({ cwd: repo.dir, base });
    expect(result).toMatchObject({ ok: true, errors: [] });
    expect(result.summary).toMatch(/^3 findings, 0 new against /);
    // The base checkout linked to this node_modules; removing the checkout must not follow the link.
    expect(existsSync(path.join(repo.dir, "node_modules/left-pad/package.json"))).toBe(true);
  });

  it("fails on an export this change adds, with what, fix and exemption", () => {
    const base = setup();
    repo.write(
      "src/lib/a.ts",
      "export const used = 1;\nexport const stale = 2;\nexport const extra = 3;\n",
    );
    const result = runUnused({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual([
      "A new unused export (not imported anywhere):",
      "  src/lib/a.ts:3 extra",
      expect.stringMatching(
        /^Fix: delete the export.*Exemption: .*knip configuration .*owner reviews/,
      ),
      expect.stringMatching(/the 3 that .* already has are tolerated.*docs\/unused\.md$/),
    ]);
    // Tags in comments are no exemption: they hide an export without review.
    expect(result.errors.join("\n")).not.toMatch(/@public|@beta|@alias/);
  });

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

  it("fails on a new unused file and a new unused dependency", () => {
    const base = setup();
    repo.write("src/also-orphan.ts", "export const x = 1;\n");
    repo.write(
      "package.json",
      JSON.stringify({
        name: "app",
        private: true,
        type: "module",
        main: "src/index.ts",
        dependencies: { "left-pad": "1.3.0" },
        devDependencies: { "is-odd": "3.0.1" },
      }),
    );
    const errors = runUnused({ cwd: repo.dir, base }).errors.join("\n");
    expect(errors).toMatch(
      /A new unused file \(no entry point imports it\):\n {2}src\/also-orphan\.ts\n/,
    );
    expect(errors).toMatch(
      /A new unused dependency .*:\n {2}package\.json:\d+ devDependencies is-odd\n/,
    );
    expect(errors).not.toMatch(/left-pad/);
  });

  it("fails on a tracked file that .gitignore excludes", () => {
    const base = setup();
    repo.write(".gitignore", "src/hidden.ts\n");
    repo.write("src/hidden.ts", "export const hidden = 1;\n");
    repo.stage(".gitignore");
    repo.git("add", "-f", "src/hidden.ts");
    repo.commit("hide an unused file");
    const result = runUnused({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(
      /^knip does not analyse these tracked files, because \.gitignore excludes them, and this change adds or edits them or the ignore rules: src\/hidden\.ts\. .* Fix: change the \.gitignore rule so it no longer matches them, .*`dir\/\*`\), then add `!dir\/file`\. A file knip must not analyse is then excluded in the knip configuration .* The knip configuration alone does not exempt a file that \.gitignore excludes: this check reads only the ignore rules\.$/,
    );
  });

  it("needs the .gitignore rule changed, not only the knip configuration, for an ignored tracked file", () => {
    // The base already has a tracked file in a directory .gitignore excludes.
    repo.write(".gitignore", "src/legacy/\n");
    repo.write("src/legacy/old.js", "export const old = 1;\n");
    repo.git("add", "-f", "src/legacy/old.js");
    const base = setup();
    // The change only adds an unrelated rule; every ignored tracked file counts then.
    repo.write(".gitignore", "src/legacy/\n.DS_Store\n");
    repo.commit("ignore .DS_Store");
    const unrelated = runUnused({ cwd: repo.dir, base });
    expect(unrelated.ok).toBe(false);
    expect(unrelated.errors[0]).toMatch(/or the ignore rules: src\/legacy\/old\.js\./);
    // The knip configuration alone does not help, and the message says so.
    repo.write("knip.json", JSON.stringify({ entry: ["src/index.ts"], ignore: ["src/legacy/**"] }));
    repo.commit("exempt it in the knip configuration");
    const knipOnly = runUnused({ cwd: repo.dir, base });
    expect(knipOnly.ok).toBe(false);
    expect(knipOnly.errors[0]).toMatch(
      /The knip configuration alone does not exempt a file that \.gitignore excludes/,
    );
    // "!path" after a rule that excludes the parent directory re-includes nothing.
    repo.write(".gitignore", "src/legacy/\n!src/legacy/old.js\n.DS_Store\n");
    repo.commit("re-include the file after the directory rule");
    expect(runUnused({ cwd: repo.dir, base }).ok).toBe(false);
    // As the message says: exclude the directory's contents, then re-include the file.
    repo.write(".gitignore", "src/legacy/*\n!src/legacy/old.js\n.DS_Store\n");
    repo.commit("exclude the contents, re-include the file");
    expect(runUnused({ cwd: repo.dir, base })).toMatchObject({ ok: true, errors: [] });
  });

  it("fails when the change ignores an existing file that would report a new finding", () => {
    const base = setup();
    // src/lib/a.ts loses the last import of `used`, and .gitignore hides it from knip.
    repo.write("src/index.ts", "console.log(1);\nexport {};\n");
    repo.write(".gitignore", "src/lib/a.ts\n");
    repo.commit("drop the import, ignore the module");
    const result = runUnused({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    expect(result.errors.join("\n")).toMatch(/or the ignore rules: src\/lib\/a\.ts\./);
  });

  it("keeps the findings of files git sees as renamed", () => {
    const base = setup();
    repo.move("src/lib/a.ts", "src/core/a.ts");
    repo.move("src/orphan.ts", "src/old/orphan.ts");
    repo.write("src/index.ts", 'import { used } from "./core/a.ts";\nconsole.log(used);\n');
    const result = runUnused({ cwd: repo.dir, base });
    expect(result).toMatchObject({ ok: true, errors: [] });
  });

  it("reports an export that lost its last import in this change", () => {
    const base = setup();
    repo.write("src/index.ts", "console.log(1);\nexport {};\n");
    const errors = runUnused({ cwd: repo.dir, base }).errors.join("\n");
    expect(errors).toMatch(/src\/lib\/a\.ts/);
  });

  it("uses the repository's knip configuration", () => {
    repo.write("knip.json", JSON.stringify({ entry: ["src/index.ts"], ignore: ["src/legacy/**"] }));
    const base = setup();
    repo.write("src/legacy/old.ts", "export const old = 1;\n");
    expect(runUnused({ cwd: repo.dir, base }).ok).toBe(true);
  });

  it("analyses both sides with the working tree's knip configuration", () => {
    repo.write(
      "package.json",
      JSON.stringify({
        name: "app",
        private: true,
        type: "module",
        main: "src/index.ts",
        dependencies: { "left-pad": "1.3.0" },
        knip: { ignoreDependencies: ["left-pad"], ignore: ["src/orphan.ts"] },
      }),
    );
    repo.write("src/index.ts", 'import { used } from "./lib/a.ts";\nconsole.log(used);\n');
    repo.write("src/lib/a.ts", "export const used = 1;\n");
    repo.write("src/orphan.ts", "export const orphan = 1;\n");
    const base = repo.commit("base with package.json#knip");
    // A stricter configuration (owner-reviewed) reports existing code; that is not new.
    repo.write(
      "package.json",
      JSON.stringify({
        name: "app",
        private: true,
        type: "module",
        main: "src/index.ts",
        dependencies: { "left-pad": "1.3.0" },
      }),
    );
    repo.write("knip.json", JSON.stringify({ entry: ["src/index.ts"] }));
    const result = runUnused({ cwd: repo.dir, base });
    expect(result).toMatchObject({ ok: true, errors: [] });
    expect(result.summary).toMatch(/^2 findings, 0 new/);
  });

  describe("a change that removes a package a configuration file of the base imports", () => {
    // U8 of the review: knip loads vite.config.ts at the base, which imports fake-plugin; the
    // change drops the plugin, so the working tree's node_modules no longer has it.

    it("installs the base's own dependencies and analyses it again", () => {
      const base = setupPlugin();
      const calls: string[] = [];
      const result = runUnused({
        cwd: repo.dir,
        base,
        installBaseDependencies: (dir) => {
          calls.push(dir);
          // What `npm ci` in the checkout would install: the base's packages, plugin included.
          for (const name of ["vite", "fake-plugin"]) {
            cpSync(path.join(repo.dir, "node_modules/vite"), path.join(dir, "node_modules", name), {
              recursive: true,
            });
          }
          writeFileSync(
            path.join(dir, "node_modules/fake-plugin/index.js"),
            "export default () => ({});\n",
          );
          return "stub install";
        },
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatch(/od-harness-base-/);
      expect(result).toMatchObject({ ok: true, errors: [] });
      expect(result.notes.join("\n")).toMatch(
        /knip cannot load the tool configuration of .* with this change's dependencies; installed its own dependencies \(`stub install`\) and analysed it again\./,
      );
      // The install went into the checkout, not through a link into this node_modules.
      expect(existsSync(path.join(repo.dir, "node_modules/fake-plugin"))).toBe(false);
      expect(existsSync(path.join(repo.dir, "node_modules/vite/index.js"))).toBe(true);
    });

    it("says what failed when the base still cannot be analysed", () => {
      const base = setupPlugin();
      let calls = 0;
      const run = (): unknown =>
        runUnused({
          cwd: repo.dir,
          base,
          installBaseDependencies: () => {
            calls++;
            return "stub install";
          },
        });
      expect(run).toThrow(
        /knip cannot load the tool configuration of .* with this change's dependencies \(knip said: .*fake-plugin.*\), nor with its own dependencies \(`stub install` in its checkout\)/s,
      );
      expect(run).not.toThrow(/install the dependencies first/);
      expect(calls).toBe(2);
    });

    it("says so when the base has no lockfile to install from", () => {
      const base = setupPlugin();
      expect(() => runUnused({ cwd: repo.dir, base })).toThrow(
        /with this change's dependencies \(knip said: .*\), and the dependencies of .* could not be installed in its checkout: it has no package-lock\.json or pnpm-lock\.yaml/s,
      );
    });
  });

  it("stops with an environment error when knip fails", () => {
    const base = setup();
    repo.write("knip.json", "{ not json");
    expect(() => runUnused({ cwd: repo.dir, base })).toThrow(/knip failed on the working tree/);
  });

  it("stops with a usage error when the base commit is missing", () => {
    setup();
    expect(() => runUnused({ cwd: repo.dir, base: "no-such-ref" })).toThrow(
      /cannot resolve base ref/,
    );
  });
});

describe("KNIP_CONFIGS", () => {
  it("lists the configuration files of the knip version od-harness depends on", async () => {
    // Not exported by knip's package.json; read from the file next to its entry point.
    const entry = createRequire(import.meta.url).resolve("knip");
    const constants = (await import(
      pathToFileURL(path.join(path.dirname(entry), "constants.js")).href
    )) as {
      KNIP_CONFIG_LOCATIONS: string[];
    };
    expect(KNIP_CONFIGS).toEqual(constants.KNIP_CONFIG_LOCATIONS);
  });
});

describe("oxc-parser", () => {
  it("is the version knip reads JSDoc tags with", () => {
    // The comments od-harness checks are the comments knip reads only with the same parser.
    expect(parserVersion(import.meta.url)).toBe(
      parserVersion(createRequire(import.meta.url).resolve("knip")),
    );
  });
});

describe("taggedDeclarations", () => {
  it("spans the comment and the declaration it documents", () => {
    const text = [
      "/** @public */ export const sameLine = 1;", // 1
      "/**", // 2
      " * Docs.", // 3
      " * @beta", // 4
      " */", // 5
      "", // 6
      "// a line comment", // 7
      "export function later() {}", // 8
      "/** @alias */", // 9
      "export {", // 10
      "  a,", // 11
      "  b,", // 12
      "};", // 13
      "/** @internal */", // 14
      "export const notHiding = 1;", // 15
      "/** see the @publicApi docs */", // 16
      "export const alsoNot = 1;", // 17
    ].join("\n");
    expect(taggedDeclarations(text)).toEqual([
      { tag: "@public", start: 1, end: 1 },
      { tag: "@beta", start: 2, end: 8 },
      { tag: "@alias", start: 9, end: 13 },
    ]);
  });

  it("finds tags in comments only, as the parser reads them", () => {
    const text = [
      'const a = "/** @public */";', // 1: a string
      "const b = '/** @beta */';", // 2: a string
      "const c = `/** @alias ${'*/'} */`;", // 3: a template literal
      'const glob = "src/**"; // opens no comment', // 4: a string ending in /**
      "const re = /\\/\\*\\* @public/;", // 5: a regular expression
      "// /** @public */ in a line comment", // 6: a line comment of its own, which knip reads
      "export const plain = 1;", // 7
      "/** @beta */ /** @public */ export const two = 1;", // 8: two JSDoc comments on one line
      "const d = `${/** @alias */ 1}`;", // 9: a comment inside a template expression
      "/* api */ /** @public */", // 10
      "export const after = 1;", // 11
    ].join("\n");
    expect(taggedDeclarations(text)).toEqual([
      { tag: "@public", start: 6, end: 7 },
      { tag: "@beta", start: 8, end: 8 },
      { tag: "@public", start: 8, end: 8 },
      { tag: "@alias", start: 9, end: 9 },
      { tag: "@public", start: 10, end: 11 },
    ]);
  });

  it("reads tags as knip does: block and own-line comments, grouped while only blanks separate them", () => {
    const text = [
      "/* @public */", // 1: a block comment that is not JSDoc
      "export const block = 1;", // 2
      "/*", // 3
      " * Kept for the plugin API.", // 4
      " * @beta", // 5
      " */", // 6
      "export const multiLine = 1;", // 7
      "\t // @alias", // 8: indented with a tab and a space, still a line of its own
      "export const lineOwn = 1;", // 9
      "// Kept for the plugin API.", // 10: a group of two line comments
      "// @public", // 11
      "export const lineGroup = 1;", // 12
      "/** @public */", // 13
      "/* note */", // 14: same group, so the tag documents line 16
      "", // 15
      "export const afterNote = 1;", // 16
      "export const trailing = 1; // @public", // 17: after code, knip ignores it
      "export const next = 1;", // 18
      "/** @alias */ export {", // 19: a multi-line list on the comment's line
      "  a,", // 20
      "};", // 21
    ].join("\n");
    expect(taggedDeclarations(text)).toEqual([
      { tag: "@public", start: 1, end: 2 },
      { tag: "@beta", start: 3, end: 7 },
      { tag: "@alias", start: 8, end: 9 },
      { tag: "@public", start: 11, end: 12 },
      { tag: "@public", start: 13, end: 16 },
      { tag: "@alias", start: 19, end: 21 },
    ]);
  });

  it("ends an export list at its closing brace, not at a brace in a comment", () => {
    const text = [
      "/** @public */", // 1
      "export {", // 2
      "  other, // see {}", // 3
      "  hidden,", // 4
      "};", // 5
      "/** @beta */", // 6
      "export { // keep {}", // 7: a brace in a comment on the list's first line
      "  later,", // 8
      "};", // 9
    ].join("\n");
    expect(taggedDeclarations(text)).toEqual([
      { tag: "@public", start: 1, end: 5 },
      { tag: "@beta", start: 6, end: 9 },
    ]);
  });

  it("reads JSX by the file name", () => {
    const text =
      "export const el = <p>/** @public */ text</p>;\n/** @beta */\nexport const x = 1;\n";
    expect(taggedDeclarations(text, "src/view.tsx")).toEqual([{ tag: "@beta", start: 2, end: 3 }]);
  });
});

const f = (type: Finding["type"], file: string, name = file): Finding => ({ type, file, name });

describe("addedFindings and followRenames", () => {
  it("counts duplicates and ignores lines", () => {
    const base = [f("exports", "a.ts", "x"), { ...f("exports", "a.ts", "y"), line: 3 }];
    const head = [
      { ...f("exports", "a.ts", "y"), line: 9 },
      f("exports", "a.ts", "x"),
      f("exports", "a.ts", "x"),
    ];
    expect(addedFindings(base, head)).toEqual([f("exports", "a.ts", "x")]);
  });

  it("moves base findings to the new path of a renamed file", () => {
    const renames = new Map([["new/a.ts", "old/a.ts"]]);
    expect(followRenames([f("files", "old/a.ts"), f("exports", "old/a.ts", "x")], renames)).toEqual(
      [f("files", "new/a.ts"), f("exports", "new/a.ts", "x")],
    );
  });
});
