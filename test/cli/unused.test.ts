// od-harness unused runs the knip version od-harness depends on, in throwaway repositories.
import { existsSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { taggedDeclarations } from "../../src/cli/hiding.ts";
import { type Finding, addedFindings, followRenames, runUnused } from "../../src/cli/unused.ts";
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
    // JSDoc tags are no exemption: they hide an export without review.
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
        `This change adds JSDoc tags that hide exports from knip, or exports under such a tag: src/lib/a.ts:3 (${tag}). knip never reports an export tagged @public, @beta or @alias, so the tag takes it out of this gate without review. Fix: remove the tag; delete the export if nothing imports it, or import it where it is used. Exemption: an export used where knip cannot see it goes into the knip configuration ("entry", "ignore", "ignoreExportsUsedInFile"), which the owner reviews.`,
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
      /^This change adds or edits tracked files that \.gitignore excludes: src\/hidden\.ts\. knip does not analyse ignored files.* Fix: remove the \.gitignore rule .* Exemption: .*knip configuration, which the owner reviews\.$/,
    );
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
});

describe("addedFindings and followRenames", () => {
  const f = (type: Finding["type"], file: string, name = file): Finding => ({ type, file, name });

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
