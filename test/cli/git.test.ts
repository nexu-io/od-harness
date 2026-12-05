// changedLines parses `git diff` output; file names and added lines must not confuse it.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { changedLines } from "../../src/cli/git.ts";
import { createRepo, type TempRepo } from "./repo.ts";

let repo: TempRepo;
beforeEach(() => {
  repo = createRepo();
});
afterEach(() => repo.cleanup());

describe("changedLines", () => {
  it("reads paths with a space, which git ends with a TAB in the diff header", () => {
    repo.write("src/my copy.ts", "a\n");
    const base = repo.commit("base");
    repo.write("src/my copy.ts", "a\nb\n");
    repo.write("src/new copy.ts", "n\n");
    repo.commit("change");
    expect([...changedLines(repo.dir, base, [])]).toEqual([
      ["src/my copy.ts", [[2, 2]]],
      ["src/new copy.ts", [[1, 1]]],
    ]);
  });

  it("reads C-quoted paths: quotes, control characters, non-ASCII", () => {
    repo.write('src/q"uote.ts', "a\n");
    repo.write("src/ta\tb.ts", "a\n");
    repo.write("src/back\\slash.ts", "a\n");
    repo.write("src/复制.ts", "a\n");
    const base = repo.commit("base");
    for (const file of ['src/q"uote.ts', "src/ta\tb.ts", "src/back\\slash.ts", "src/复制.ts"]) {
      repo.write(file, "a\nb\n");
    }
    repo.commit("change");
    expect(new Map(changedLines(repo.dir, base, []))).toEqual(
      new Map([
        ["src/back\\slash.ts", [[2, 2]]],
        ['src/q"uote.ts', [[2, 2]]],
        ["src/ta\tb.ts", [[2, 2]]],
        ["src/复制.ts", [[2, 2]]],
      ]),
    );
  });

  it("reads octal escapes, which git writes for control characters without a C escape", () => {
    // \x01 has no letter escape: git writes "src/ctl\001.ts" even with core.quotePath=false.
    repo.write("src/ctl\x01.ts", "a\n");
    const base = repo.commit("base");
    repo.write("src/ctl\x01.ts", "a\nb\n");
    repo.write("src/new\x01\x7f.ts", "n\n");
    repo.commit("change");
    expect(repo.git("diff", "--name-only", base)).toMatch(/^"src\/ctl\\001\.ts"$/m);
    expect(new Map(changedLines(repo.dir, base, []))).toEqual(
      new Map([
        ["src/ctl\x01.ts", [[2, 2]]],
        ["src/new\x01\x7f.ts", [[1, 1]]],
      ]),
    );
  });

  it("does not take an added line that starts with ++ for a file header", () => {
    repo.write("src/x.ts", "let counter = 0;\nexport { counter };\n");
    const base = repo.commit("base");
    repo.write(
      "src/x.ts",
      "++ counter;\nlet counter = 0;\nexport { counter };\nconst later = 1;\n",
    );
    repo.commit("change");
    expect([...changedLines(repo.dir, base, [])]).toEqual([
      [
        "src/x.ts",
        [
          [1, 1],
          [4, 4],
        ],
      ],
    ]);
  });

  it.each(["-diff", "binary"])("reads a file that .gitattributes marks %s as text", (attribute) => {
    repo.write("src/a.ts", "a\n");
    const base = repo.commit("base");
    repo.write(".gitattributes", `src/*.ts ${attribute}\n`);
    repo.write("src/a.ts", "a\nb\n");
    repo.write("src/new.ts", "n\nm\n");
    repo.commit("change");
    expect(repo.git("diff", base, "--", "src/new.ts")).toMatch(/^Binary files /m);
    expect(new Map(changedLines(repo.dir, base, []))).toEqual(
      new Map([
        [".gitattributes", [[1, 1]]],
        ["src/a.ts", [[2, 2]]],
        ["src/new.ts", [[1, 2]]],
      ]),
    );
  });

  it("reads a file with a NUL byte as text", () => {
    const base = repo.commit("base");
    repo.write("src/nul.ts", 'export const nul = "\0";\nexport const next = 1;\n');
    repo.commit("change");
    expect(repo.git("diff", base)).toMatch(/^Binary files /m);
    expect([...changedLines(repo.dir, base, [])]).toEqual([["src/nul.ts", [[1, 2]]]]);
  });

  it("reads only the files the pathspecs select, tracked and untracked", () => {
    repo.write("src/a.ts", "a\n");
    repo.write("notes.txt", "a\n");
    const base = repo.commit("base");
    repo.write("src/a.ts", "a\nb\n");
    repo.write("notes.txt", "a\nb\n");
    repo.commit("change");
    repo.write("src/untracked.ts", "u\n");
    repo.write("untracked.txt", "u\n");
    expect(new Map(changedLines(repo.dir, base, [":(glob)**/*.ts"]))).toEqual(
      new Map([
        ["src/a.ts", [[2, 2]]],
        ["src/untracked.ts", [[1, Number.MAX_SAFE_INTEGER]]],
      ]),
    );
  });

  it("counts a file whole that a change renames from outside the pathspecs", () => {
    // The base holds the text in a file no gate reads; renamed to .ts, all of it is new to them.
    repo.write("src/b.txt", "1\n2\n3\n4\n5\n6\n7\n8\n");
    const base = repo.commit("base");
    repo.move("src/b.txt", "src/b.ts");
    repo.commit("rename");
    expect([...changedLines(repo.dir, base, [])]).toEqual([]);
    expect([...changedLines(repo.dir, base, [":(glob)**/*.ts"])]).toEqual([["src/b.ts", [[1, 8]]]]);
  });

  it("follows renames and counts untracked files whole", () => {
    repo.write("src/a.ts", "1\n2\n3\n4\n5\n6\n7\n8\n");
    const base = repo.commit("base");
    repo.move("src/a.ts", "src/moved/a.ts");
    repo.write("src/moved/a.ts", "1\n2\n3\nfour\n5\n6\n7\n8\n");
    repo.write("src/untracked.ts", "u\n");
    const changed = changedLines(repo.dir, base, []);
    expect(changed.get("src/moved/a.ts")).toEqual([[4, 4]]);
    expect(changed.get("src/untracked.ts")).toEqual([[1, Number.MAX_SAFE_INTEGER]]);
    expect(changed.has("src/a.ts")).toBe(false);
  });
});
