// od-harness clones runs the jscpd binary od-harness depends on, in throwaway repositories.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runJscpd } from "jscpd";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JSCPD_SETTINGS, runClones } from "../../src/cli/clones.ts";
import { JSCPD_EXTENSIONS, nodeShebangFiles } from "../../src/cli/hiding.ts";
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

/** `block` without type annotations, for JavaScript files. */
const jsBlock = (name: string): string =>
  block(name).replace("(input: number[]): number", "(input)");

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

  it.each(["-diff", "binary"])(
    "fails on a new clone in a file that .gitattributes marks %s: its lines are read as text",
    (attribute) => {
      const base = setup();
      repo.write(".gitattributes", `src/c.ts ${attribute}\n`);
      repo.write("src/c.ts", `export const c = 4;\n${block("third")}`);
      repo.commit("copy");
      const result = runClones({ cwd: repo.dir, base });
      expect(result.ok).toBe(false);
      expect(result.errors[1]).toMatch(/src\/c\.ts:2-/);
      expect(result.summary).not.toMatch(/re-paired/);
    },
  );

  it("counts a new clone in a node script without a script extension, which jscpd scans", () => {
    repo.write("bin/one", `#!/usr/bin/env node\n${jsBlock("first")}`);
    repo.write("src/other.js", "export const other = 3;\n");
    const base = repo.commit("base");
    repo.write("bin/two", `#!/usr/bin/env node\n${jsBlock("second")}`);
    repo.commit("copy");
    const result = runClones({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    expect(result.errors[1]).toMatch(/bin\/(one|two):\d+-\d+ duplicates bin\/(one|two):/);
    expect(result.summary).not.toMatch(/re-paired/);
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
    expect(Object.keys(JSCPD_SETTINGS).toSorted()).toEqual([
      "format",
      "minLines",
      "minTokens",
      "mode",
    ]);
  });

  it("fails when the change adds jscpd:ignore markers in comments", () => {
    const base = setup();
    repo.write(
      "src/c.ts",
      `// jscpd:ignore-start\nexport const c = 4;\n${block("third")}// jscpd:ignore-end\n`,
    );
    const result = runClones({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    // jscpd honours the markers, so the copy itself is not reported: only the markers fail.
    expect(result.errors[0]).toMatch(
      /^This change adds jscpd:ignore markers \(jscpd:ignore-start or jscpd:ignore-end\): src\/c\.ts \(2\)\. jscpd honours the marker text anywhere in a file, in a comment, a string or code, .* Fix: remove the marker text and deduplicate the code\. Exemption: .*"clones": \{"ignore"/,
    );
    expect(result.errors.join("\n")).not.toMatch(/duplicated fragment/);
  });

  it("fails when the change moves existing jscpd:ignore markers around a new clone", () => {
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
      /^This change adds jscpd:ignore markers .*: src\/c\.ts \(2\)\./,
    );
  });

  it("fails on a marker in a string, a template literal or JSX: jscpd honours it there too", () => {
    const base = setup();
    repo.write(
      "src/m.ts",
      'export const start = "// jscpd:ignore-start";\nexport const end = `/* jscpd:ignore-start */`;\n',
    );
    repo.write("src/view.tsx", 'export const view = <p>{"// jscpd:ignore-start"}</p>;\n');
    const result = runClones({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(
      /^This change adds jscpd:ignore markers .*: src\/m\.ts \(2\), src\/view\.tsx \(1\)\./,
    );
  });

  it.each([
    [
      "a string",
      'export const s0 = "jscpd:ignore-start";',
      'export const s1 = "jscpd:ignore-end";',
    ],
    [
      "a regular expression",
      "export const r0 = /jscpd:ignore-start/;",
      "export const r1 = /jscpd:ignore-end/;",
    ],
    ["a labelled statement", "jscpd:ignore-start;", "jscpd:ignore-end;"],
  ])("fails on markers without comment syntax around a new clone, in %s", (_, start, end) => {
    const base = setup();
    repo.write(
      "src/c.ts",
      `const ignore = 1, start = 2, end = 3;\n${start}\n${block("third")}${end}\n`,
    );
    const result = runClones({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    // jscpd hides the copy: the markers are what fails.
    expect(result.errors.join("\n")).not.toMatch(/duplicated fragment/);
    expect(result.errors[0]).toMatch(
      /^This change adds jscpd:ignore markers .*: src\/c\.ts \(2\)\./,
    );
  });

  it("fails when the change only adds the end marker after an unpaired start in the base", () => {
    repo.write("src/c.ts", "// jscpd:ignore-start\nexport const c = 4;\n");
    const base = setup();
    repo.write(
      "src/c.ts",
      `// jscpd:ignore-start\nexport const c = 4;\n${block("third")}// jscpd:ignore-end\n`,
    );
    repo.commit("close the old marker around a copy");
    const result = runClones({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    expect(result.errors.join("\n")).not.toMatch(/duplicated fragment/);
    expect(result.errors[0]).toMatch(
      /^This change adds jscpd:ignore markers .*: src\/c\.ts \(1\)\./,
    );
  });

  it("checks a file with a syntax error by its text as well", () => {
    const base = setup();
    repo.write("src/m.ts", "export const m = ;\n// jscpd:ignore-start\nexport const n = 2;\n");
    const result = runClones({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(
      /^This change adds jscpd:ignore markers .*: src\/m\.ts \(1\)\./,
    );
  });

  // jscpd reads .es and .es6 files as JavaScript, so a copy there pairs with one in a .js file.
  it.each(["es", "es6"])(
    "fails on jscpd:ignore markers around a new clone in a .%s file, which jscpd scans",
    (ext) => {
      repo.write("src/a.js", `export const a = 1;\n${jsBlock("first")}`);
      repo.write("src/other.js", "export const other = 3;\n");
      const base = repo.commit("base");
      repo.write(`src/b.${ext}`, jsBlock("second"));
      const plain = runClones({ cwd: repo.dir, base });
      expect(plain.ok).toBe(false);
      expect(plain.errors[1]).toMatch(new RegExp(`src/b\\.${ext}:1-`));
      repo.write(
        `src/b.${ext}`,
        `// jscpd:ignore-start\n${jsBlock("second")}// jscpd:ignore-end\n`,
      );
      repo.commit("hide a copy");
      const result = runClones({ cwd: repo.dir, base });
      expect(result.ok).toBe(false);
      // jscpd hides the copy: the markers are what fails.
      expect(result.errors.join("\n")).not.toMatch(/duplicated fragment/);
      expect(result.errors[0]).toMatch(
        new RegExp(`^This change adds jscpd:ignore markers .*: src/b\\.${ext} \\(2\\)\\.`),
      );
    },
  );

  it.each([
    ["env node", "#!/usr/bin/env node"],
    ["node16", "#!/usr/bin/node16"],
    ["node after 9 KB of the first line", `#!/usr/bin/env -S ${"-x ".repeat(3000)}node`],
  ])(
    "fails on jscpd:ignore markers around a new clone in a node-shebang file without a script extension (%s)",
    (_name, firstLine) => {
      repo.write("src/a.js", `export const a = 1;\n${jsBlock("first")}`);
      repo.write("src/other.js", "export const other = 3;\n");
      const base = repo.commit("base");
      repo.write("bin/tool", `${firstLine}\n${jsBlock("second")}`);
      const plain = runClones({ cwd: repo.dir, base });
      expect(plain.ok).toBe(false);
      expect(plain.errors[0]).toMatch(/^A new duplicated fragment /);
      expect(plain.errors[1]).toMatch(/bin\/tool:2-/);
      repo.write(
        "bin/tool",
        `${firstLine}\n// jscpd:ignore-start\n${jsBlock("second")}// jscpd:ignore-end\n`,
      );
      repo.commit("hide a copy");
      const result = runClones({ cwd: repo.dir, base });
      expect(result.ok).toBe(false);
      // jscpd hides the copy: the markers are what fails.
      expect(result.errors.join("\n")).not.toMatch(/duplicated fragment/);
      expect(result.errors[0]).toMatch(
        /^This change adds jscpd:ignore markers .*: bin\/tool \(2\)\./,
      );
    },
  );

  it("leaves jscpd:ignore markers alone that the change does not touch", () => {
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

  it.each(["es", "es6"])(
    "fails on a tracked clone in a .%s file that .gitignore excludes",
    (ext) => {
      repo.write("src/a.js", `export const a = 1;\n${jsBlock("first")}`);
      repo.write("src/other.js", "export const other = 3;\n");
      const base = repo.commit("base");
      repo.write(".gitignore", `src/b.${ext}\n`);
      repo.write(`src/b.${ext}`, jsBlock("second"));
      repo.stage(".gitignore");
      repo.git("add", "-f", `src/b.${ext}`);
      repo.commit("hide a copy");
      const result = runClones({ cwd: repo.dir, base });
      expect(result.ok).toBe(false);
      expect(result.errors[0]).toMatch(
        new RegExp(
          `^jscpd does not scan these tracked files, .*or the ignore rules: src/b\\.${ext}\\. `,
        ),
      );
    },
  );

  it("fails on a tracked clone in a node-shebang file that .gitignore excludes", () => {
    repo.write("src/a.js", `export const a = 1;\n${jsBlock("first")}`);
    repo.write("src/other.js", "export const other = 3;\n");
    const base = repo.commit("base");
    repo.write(".gitignore", "bin/tool\n");
    repo.write("bin/tool", `#!/usr/bin/env node\n${jsBlock("second")}`);
    repo.stage(".gitignore");
    repo.git("add", "-f", "bin/tool");
    repo.commit("hide a copy");
    const result = runClones({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(
      /^jscpd does not scan these tracked files, .*or the ignore rules: bin\/tool\. /,
    );
  });

  it("fails when the change ignores an existing node-shebang file from the base", () => {
    repo.write("bin/tool", `#!/usr/bin/env node\n${jsBlock("first")}`);
    repo.write("src/other.js", "export const other = 3;\n");
    const base = repo.commit("base");
    repo.write(".gitignore", "bin/tool\n");
    repo.write("src/c.js", `export const c = 4;\n${jsBlock("second")}`);
    repo.commit("ignore the original, then copy it");
    const result = runClones({ cwd: repo.dir, base });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(
      /or the ignore rules: bin\/tool\. The gate cannot see their clones/,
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

describe("JSCPD_EXTENSIONS", () => {
  // Candidates: extensions that stand for JavaScript or TypeScript somewhere, and files that embed
  // scripts. Each one appears twice, so every extension jscpd scans has a clone.
  const CANDIDATES = [
    "js",
    "cjs",
    "mjs",
    "es",
    "es6",
    "jsm",
    "pac",
    "jsb",
    "jscad",
    "jsfl",
    "jslib",
    "jspre",
    "jss",
    "sjs",
    "ssjs",
    "xsjs",
    "xsjslib",
    "njs",
    "gs",
    "frag",
    "jake",
    "javascript",
    "bones",
    "_js",
    "ts",
    "mts",
    "cts",
    "d.ts",
    "d.mts",
    "jsx",
    "tsx",
    "json5",
    "vue",
    "svelte",
    "astro",
    "mdx",
    "md",
    "html",
    "htm",
  ];

  it("are the extensions jscpd scans with JSCPD_SETTINGS (review on a jscpd upgrade)", () => {
    for (const dir of ["one", "two"]) {
      for (const ext of CANDIDATES) repo.write(`${dir}/f.${ext}`, jsBlock("same"));
    }
    const temp = mkdtempSync(path.join(tmpdir(), "od-harness-jscpd-"));
    try {
      writeFileSync(path.join(temp, "jscpd.json"), JSON.stringify(JSCPD_SETTINGS));
      const args = ["--config", path.join(temp, "jscpd.json"), "--reporters", "json,silent"];
      const output = path.join(temp, "report");
      const result = runJscpd([...args, "--output", output, "--no-colors", "."], {
        cwd: repo.dir,
        encoding: "utf8",
      });
      expect(result.status).toBe(0);
      const report = JSON.parse(readFileSync(path.join(output, "jscpd-report.json"), "utf8")) as {
        duplicates: { firstFile: { name: string }; secondFile: { name: string } }[];
      };
      const scanned = new Set(
        report.duplicates
          .flatMap((clone) => [clone.firstFile.name, clone.secondFile.name])
          .map((name) => name.slice(name.lastIndexOf(".") + 1)),
      );
      expect([...scanned].toSorted()).toEqual([...JSCPD_EXTENSIONS].toSorted());
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it("pins the node shebangs jscpd scans as JavaScript (review on a jscpd upgrade)", () => {
    // [file name, first line]. File names differ in more than case (macOS).
    const shebangs: [string, string][] = [
      ["env-node", "#!/usr/bin/env node"],
      ["usr-node", "#!/usr/bin/node"],
      ["env-nodejs", "#!/usr/bin/env nodejs"],
      ["env-ts-node", "#!/usr/bin/env ts-node"],
      ["env-s-node", "#!/usr/bin/env -S node --no-warnings"],
      ["usr-node16", "#!/usr/bin/node16"],
      ["env-nodemon", "#!/usr/bin/env nodemon"],
      ["env-nodejs18", "#!/usr/bin/env nodejs18"],
      ["usr-xnode", "#!/usr/bin/xnode"],
      ["env-sh-c-node", "#!/usr/bin/env sh -c node"],
      // node after 100 KB of the first line: well past any fixed-size read.
      ["long-first-line", `#!/usr/bin/env -S ${"-x ".repeat(34_000)}node`],
      ["crlf", "#!/usr/bin/env node\r"],
      // jscpd ends the first line at \n only.
      ["lone-cr", "#!/bin/sh\rnode"],
      ["line-separator", "#!/bin/sh\u2028node"],
      // jscpd skips a node shebang that names python; the gate matches it anyway (fails closed).
      ["env-python-node", "#!/usr/bin/env python node"],
      ["env-deno", "#!/usr/bin/env deno"],
      ["env-bun", "#!/usr/bin/env bun"],
      ["env-tsx", "#!/usr/bin/env tsx"],
      ["bin-sh", "#!/bin/sh"],
      ["env-capital-node", "#!/usr/bin/env Node"],
      ["bom", "\uFEFF#!/usr/bin/env node"],
      ["leading-space", " #!/usr/bin/env node"],
      ["node-on-line-2", "#!/bin/sh\n// node"],
      ["empty-first-line", "\n#!/usr/bin/env node"],
      ["no-shebang", ""],
    ];
    for (const dir of ["one", "two"]) {
      for (const [name, header] of shebangs) {
        repo.write(`${dir}/${name}`, header ? `${header}\n${jsBlock("same")}` : jsBlock("same"));
      }
    }
    const temp = mkdtempSync(path.join(tmpdir(), "od-harness-jscpd-shebang-"));
    try {
      writeFileSync(path.join(temp, "jscpd.json"), JSON.stringify(JSCPD_SETTINGS));
      const args = ["--config", path.join(temp, "jscpd.json"), "--reporters", "json,silent"];
      const output = path.join(temp, "report");
      const result = runJscpd([...args, "--output", output, "--no-colors", "."], {
        cwd: repo.dir,
        encoding: "utf8",
      });
      expect(result.status).toBe(0);
      const report = JSON.parse(readFileSync(path.join(output, "jscpd-report.json"), "utf8")) as {
        duplicates: { firstFile: { name: string }; secondFile: { name: string } }[];
      };
      const scanned = new Set(
        report.duplicates
          .flatMap((clone) => [clone.firstFile.name, clone.secondFile.name])
          .map((name) => path.posix.basename(name)),
      );
      const expected = [
        "crlf",
        "env-node",
        "env-nodejs",
        "env-nodejs18",
        "env-nodemon",
        "env-s-node",
        "env-sh-c-node",
        "env-ts-node",
        "line-separator",
        "lone-cr",
        "long-first-line",
        "usr-node",
        "usr-node16",
        "usr-xnode",
      ];
      expect([...scanned].toSorted()).toEqual(expected);
      const matched = nodeShebangFiles(
        repo.dir,
        shebangs.map(([name]) => `one/${name}`),
      )
        .map((file) => path.posix.basename(file))
        .toSorted();
      expect(matched).toEqual([...expected, "env-python-node"].toSorted());
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
});
