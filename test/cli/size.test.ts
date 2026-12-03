import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { countLines, limitFor, runSize, SIZE_BASELINE } from "../../src/cli/size.ts";
import { createRepo, lines, type TempRepo } from "./repo.ts";

let repo: TempRepo;
beforeEach(() => {
  repo = createRepo();
});
afterEach(() => repo.cleanup());

const baseline = (): Record<string, number> =>
  (
    JSON.parse(readFileSync(path.join(repo.dir, SIZE_BASELINE), "utf8")) as {
      files: Record<string, number>;
    }
  ).files;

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
    const result = runSize({ cwd: repo.dir });
    expect(result.errors).toEqual([]);
    expect(result.checked).toBe(2);
  });

  it("fails on a new oversized file and explains how to fix it", () => {
    repo.write("src/big.ts", lines(801));
    const result = runSize({ cwd: repo.dir });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(/src\/big\.ts: 801 lines, over the 800-line budget.*split it/);
  });

  it("--init freezes current oversized files; later runs pass", () => {
    repo.write("src/big.ts", lines(900));
    repo.write("src/big.css", lines(1600));
    expect(runSize({ cwd: repo.dir, init: true }).ok).toBe(true);
    expect(baseline()).toEqual({ "src/big.css": 1600, "src/big.ts": 900 });
    expect(runSize({ cwd: repo.dir }).ok).toBe(true);
    expect(() => runSize({ cwd: repo.dir, init: true })).toThrow(/already exists/);
  });

  it("fails when a frozen file grows, even with --update, and never raises the baseline", () => {
    repo.write("src/big.ts", lines(900));
    runSize({ cwd: repo.dir, init: true });
    repo.write("src/big.ts", lines(901));
    const result = runSize({ cwd: repo.dir });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(/901 lines, frozen at 900.*may only shrink/);
    expect(runSize({ cwd: repo.dir, update: true }).ok).toBe(false);
    expect(baseline()).toEqual({ "src/big.ts": 900 });
  });

  it("requires tightening after a frozen file shrinks; --update tightens", () => {
    repo.write("src/big.ts", lines(900));
    runSize({ cwd: repo.dir, init: true });
    repo.write("src/big.ts", lines(850));
    const stale = runSize({ cwd: repo.dir });
    expect(stale.ok).toBe(false);
    expect(stale.errors[0]).toMatch(/shrank to 850 lines but the baseline still allows 900/);
    expect(baseline()).toEqual({ "src/big.ts": 900 });
    const updated = runSize({ cwd: repo.dir, update: true });
    expect(updated.ok).toBe(true);
    expect(baseline()).toEqual({ "src/big.ts": 850 });
  });

  it("drops entries for files back within budget or deleted, only via --update", () => {
    repo.write("src/a.ts", lines(900));
    repo.write("src/b.ts", lines(900));
    runSize({ cwd: repo.dir, init: true });
    repo.write("src/a.ts", lines(100));
    repo.remove("src/b.ts");
    const result = runSize({ cwd: repo.dir });
    expect(result.errors.join("\n")).toMatch(
      /src\/a\.ts: now 100 lines, within the 800-line budget/,
    );
    expect(result.errors.join("\n")).toMatch(/src\/b\.ts: listed in .* no longer exists/);
    expect(runSize({ cwd: repo.dir, update: true }).ok).toBe(true);
    expect(baseline()).toEqual({});
  });

  it("does not add new oversized files on --update", () => {
    repo.write("src/a.ts", lines(900));
    runSize({ cwd: repo.dir, init: true });
    repo.write("src/new.ts", lines(1000));
    expect(runSize({ cwd: repo.dir, update: true }).ok).toBe(false);
    expect(baseline()).toEqual({ "src/a.ts": 900 });
  });

  it("honours size.ignore in .harness/config.json and skips git-ignored files", () => {
    repo.write(".harness/config.json", JSON.stringify({ size: { ignore: ["generated/**"] } }));
    repo.write("generated/schema.ts", lines(5000));
    repo.write(".gitignore", "build/\n");
    repo.write("build/out.js", lines(5000));
    expect(runSize({ cwd: repo.dir }).ok).toBe(true);
  });
});
