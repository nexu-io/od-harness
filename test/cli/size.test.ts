import { existsSync, readFileSync, mkdtempSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { countLines, limitFor, runSize } from "../../src/cli/size.ts";
import { main } from "../../src/cli/main.ts";
import { createRepo, lines, type TempRepo } from "./repo.ts";

let repo: TempRepo;
beforeEach(() => {
  repo = createRepo();
  repo.commit("initial");
  vi.stubEnv("HARNESS_BASE_REF", undefined);
  vi.stubEnv("OD_HARNESS_BASE", undefined);
  vi.stubEnv("CI", undefined);
  vi.stubEnv("GITHUB_ACTIONS", undefined);
});
afterEach(() => {
  repo.cleanup();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("countLines / limitFor", () => {
  it("counts like wc -l, plus a final line without newline", () => {
    expect(countLines("")).toBe(0);
    expect(countLines("a\nb\n")).toBe(2);
    expect(countLines("a\nb")).toBe(2);
  });
  it("gives tests and stylesheets the larger budget", () => {
    expect(limitFor("src/a.ts")).toBe(800);
    expect(limitFor("src/a.test.ts")).toBe(1500);
    expect(limitFor("src/__tests__/helpers.ts")).toBe(1500);
    expect(limitFor("styles/app.css")).toBe(1500);
  });
});

describe("od-harness size", () => {
  it("passes when every file fits and there is no baseline", () => {
    repo.write("src/a.ts", lines(800));
    repo.write("src/a.test.ts", lines(1500));
    repo.write("README.md", lines(5000));
    const result = runSize({ cwd: repo.dir, base: "HEAD" });
    expect(result.errors).toEqual([]);
    expect(result.checked).toBe(2);
  });

  it("fails on a new oversized file and explains how to fix it", () => {
    repo.write("src/big.ts", lines(801));
    const result = runSize({ cwd: repo.dir, base: "HEAD" });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(
      /src\/big\.ts: 801 lines, over the 800-line budget.*smaller modules/,
    );
  });

  it("honours size.ignore in .harness/config.json and skips git-ignored files", () => {
    repo.write(".harness/config.json", JSON.stringify({ size: { ignore: ["generated/**"] } }));
    repo.write("generated/schema.ts", lines(5000));
    repo.write(".gitignore", "build/\n");
    repo.write("build/out.js", lines(5000));
    expect(runSize({ cwd: repo.dir, base: "HEAD" }).ok).toBe(true);
  });
});

const check = () => runSize({ cwd: repo.dir, base: "HEAD" });
const legacy = ".harness/size-baseline.json";

it("uses the base blob despite a matching increase in the working baseline", () => {
  repo.write("big.ts", lines(900));
  repo.write(legacy, '{"files":{"big.ts":900}}');
  repo.commit();
  repo.write("big.ts", lines(901));
  const inflated = '{"files":{"big.ts":901}}';
  repo.write(legacy, inflated);
  for (const flag of [[], ["--init"], ["--update"]]) {
    expect(main(["size", "--base", "HEAD", ...flag], repo.dir)).toBe(1);
    expect(readFileSync(path.join(repo.dir, legacy), "utf8")).toBe(inflated);
  }
  expect(check().diagnostics).toMatchObject([{ file: "big.ts", line: 901 }]);
  repo.write(legacy, "invalid JSON");
  repo.write("big.ts", lines(850));
  expect(check().ok).toBe(true);
  repo.commit();
  repo.write("big.ts", lines(851));
  expect(check().diagnostics).toMatchObject([{ file: "big.ts", line: 851 }]);
  repo.remove("big.ts");
  expect(check().ok).toBe(true);
});

it("never creates a size baseline in adoption or update mode", () => {
  for (const flag of ["--init", "--update"]) {
    expect(main(["size", "--base", "HEAD", flag], repo.dir)).toBe(0);
    expect(existsSync(path.join(repo.dir, legacy))).toBe(false);
  }
});

it("applies the standard limit when an existing file crosses it", () => {
  repo.write("a.ts", lines(800));
  repo.write("app.css", lines(1500));
  repo.commit();
  repo.write("a.ts", lines(801));
  repo.write("app.css", lines(1501));
  expect(check().diagnostics).toMatchObject([
    { file: "a.ts", line: 801 },
    { file: "app.css", line: 1501 },
  ]);
});

it("follows a staged rename and checks growth at the new path", () => {
  repo.write("big.ts", lines(950));
  repo.commit();
  repo.move("big.ts", "new.ts");
  expect(check().ok).toBe(true);
  repo.write("new.ts", lines(951));
  expect(check().diagnostics).toMatchObject([{ file: "new.ts", line: 951 }]);
});

it("follows a case-only rename and checks growth at the new spelling", () => {
  repo.write("Foo.ts", lines(900));
  repo.commit();
  repo.move("Foo.ts", "foo.ts");
  expect(check().ok).toBe(true);
  repo.write("foo.ts", lines(901));
  expect(check().diagnostics).toMatchObject([{ file: "foo.ts", line: 901 }]);
});

it("keeps a differently cased untracked file separate from a staged rename", () => {
  repo.write("Foo.ts", lines(900));
  repo.commit();
  repo.move("Foo.ts", "Bar.ts");
  repo.write("foo.ts", lines(900));
  expect(check().diagnostics).toMatchObject([{ file: "foo.ts", line: 801 }]);
});

it("applies the standard budget to a file moved out of size.ignore", () => {
  repo.write(".harness/config.json", '{"size":{"ignore":["generated/**"]}}');
  repo.write("generated/big.ts", lines(900));
  repo.commit();
  expect(check().ok).toBe(true);
  repo.move("generated/big.ts", "src/big.ts");
  expect(check().diagnostics).toMatchObject([{ file: "src/big.ts", line: 801 }]);
});

it("checks existing budgets and cross-directory arrivals from a subdirectory", () => {
  repo.write("scope/kept.ts", lines(900));
  repo.write("outside/imported.ts", lines(900));
  repo.commit();
  const checkScope = () => runSize({ cwd: path.join(repo.dir, "scope"), base: "HEAD" });
  expect(checkScope().ok).toBe(true);
  repo.move("outside/imported.ts", "scope/imported.ts");
  expect(check().ok).toBe(true);
  expect(checkScope().diagnostics).toMatchObject([{ file: "imported.ts", line: 801 }]);

  repo.write("scope/kept.ts", lines(901));
  expect(checkScope().diagnostics).toMatchObject([
    { file: "imported.ts", line: 801 },
    { file: "kept.ts", line: 901 },
  ]);
});

it("keeps a moved source file at its base size even when the destination budget is larger", () => {
  repo.write("old.ts", lines(900));
  repo.commit();
  repo.move("old.ts", "new.test.ts");
  repo.write("new.test.ts", lines(901));
  expect(check().diagnostics).toMatchObject([{ file: "new.test.ts", line: 901 }]);
});

it("checks untracked and substantially rewritten destinations as new files", () => {
  repo.write("old.ts", lines(900));
  repo.commit();
  repo.remove("old.ts");
  repo.write("new.ts", lines(900));
  expect(check().diagnostics).toMatchObject([{ file: "new.ts", line: 801 }]);
  repo.write("new.ts", "// unrelated\n".repeat(900));
  repo.stage("old.ts", "new.ts");
  expect(check().diagnostics).toMatchObject([{ file: "new.ts", line: 801 }]);
});

it("grants at most one split destination the original ceiling", () => {
  repo.write("big.ts", lines(2000));
  repo.commit();
  repo.move("big.ts", "a.ts");
  repo.write("a.ts", lines(1150));
  repo.write("b.ts", lines(2000).split("\n").slice(1150).join("\n"));
  repo.stage("a.ts", "b.ts");
  expect(check().diagnostics).toMatchObject([{ file: "b.ts", line: 801 }]);
  repo.write("b.ts", lines(800));
  expect(check().ok).toBe(true);
  repo.write("big.ts", lines(900)); // untracked at the staged rename's old path
  expect(check().diagnostics).toMatchObject([{ file: "a.ts", line: 801 }]);
});

it.each(["notes.md", "big.test.ts"])(
  "does not transfer a budget from %s to ordinary source",
  (from) => {
    repo.write(from, lines(900));
    repo.commit();
    repo.move(from, "big.ts");
    expect(check().diagnostics).toMatchObject([{ file: "big.ts", line: 801 }]);
  },
);

it("compares with the event commit directly and the configured local branch point otherwise", () => {
  repo.write("big.ts", lines(910));
  const fork = repo.commit();
  repo.write("big.ts", lines(850));
  const tip = repo.commit();
  repo.git("switch", "--quiet", "-c", "topic", fork);
  repo.commit("topic");
  repo.write(".harness/config.json", '{"verify":{"base":"main"}}');
  expect(runSize({ cwd: repo.dir }).ok).toBe(true);
  vi.stubEnv("HARNESS_BASE_REF", tip);
  expect(runSize({ cwd: repo.dir }).diagnostics).toMatchObject([{ file: "big.ts", line: 851 }]);
  expect(runSize({ cwd: repo.dir, mergeBase: "main" }).ok).toBe(true);
});

it("fails closed for missing refs, absent event bases and unrelated histories", () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const base = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--orphan", "other");
  repo.commit();
  for (const args of [[], ["--base", "absent"], ["--base", base], ["--merge-base", base]]) {
    expect(main(["size", ...args], repo.dir)).toBe(2);
    expect(vi.mocked(console.error).mock.lastCall?.[0]).toMatch(/fetch/i);
  }
  vi.stubEnv("CI", "true");
  expect(main(["size"], repo.dir)).toBe(2);
  vi.stubEnv("HARNESS_BASE_REF", "");
  expect(main(["size"], repo.dir)).toBe(2);
  vi.stubEnv("HARNESS_BASE_REF", "HEAD");
  expect(main(["size"], repo.dir)).toBe(2);
  expect(main(["size", "--base", "HEAD", "--merge-base", "main"], repo.dir)).toBe(2);
});

it("requires enough history to connect a shallow checkout to the fetched base", () => {
  const base = repo.git("rev-parse", "HEAD");
  repo.commit("tip");
  const dir = mkdtempSync(path.join(tmpdir(), "od-size-shallow-"));
  try {
    execFileSync("git", ["clone", "-q", "--depth=1", pathToFileURL(repo.dir).href, dir]);
    execFileSync("git", ["fetch", "-q", "--depth=1", "origin", base], { cwd: dir });
    for (const flag of ["--merge-base", "--base"]) {
      expect(() =>
        runSize({ cwd: dir, ...(flag === "--base" ? { base } : { mergeBase: base }) }),
      ).toThrow(/fetch/i);
    }
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
