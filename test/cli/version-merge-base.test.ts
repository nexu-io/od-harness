// `od-harness --version`, and `ratchet --merge-base <ref>` for local runs: compare with
// `git merge-base HEAD <ref>`, as od-platform's `check-api --merge-base` does, and skip with a
// warning when there is no merge base.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../../src/cli/main.ts";
import { createRepo, type TempRepo } from "./repo.ts";

const root = path.resolve(import.meta.dirname, "../..");
const version = (
  JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
    version: string;
  }
).version;

let repo: TempRepo;
beforeEach(() => {
  repo = createRepo();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  repo.cleanup();
  vi.restoreAllMocks();
});

const out = (stream: "log" | "warn" | "error"): string =>
  vi
    .mocked(console[stream])
    .mock.calls.map((c) => c.map(String).join(" "))
    .join("\n");

const suppressions = (count: number): string =>
  JSON.stringify({ "src/a.ts": { "no-console": { count } } }, null, 2);

describe("od-harness --version", () => {
  it("prints the package version and exits 0", () => {
    expect(main(["--version"], repo.dir)).toBe(0);
    expect(out("log")).toBe(version);
  });

  it("is listed in the help", () => {
    expect(main(["--help"], repo.dir)).toBe(0);
    expect(out("log")).toMatch(/--version/);
  });
});

describe("od-harness ratchet --merge-base", () => {
  /**
   * main: A (baseline 2) → B (a violation fixed, baseline 1). The working tree is a branch that
   * left main at A and did not touch the baseline: against main it looks like growth, against the
   * merge base it does not.
   */
  function branchBehindMain(): void {
    repo.write("src/a.ts", "export const a = 1;\n");
    repo.write("oxlint-suppressions.json", suppressions(2));
    repo.commit("A");
    repo.git("branch", "feature");
    repo.write("oxlint-suppressions.json", suppressions(1));
    repo.commit("B");
    repo.git("checkout", "-q", "feature");
    repo.write("src/b.ts", "export const b = 1;\n");
  }

  it("compares with the merge base, not the tip of <ref>", () => {
    branchBehindMain();
    expect(main(["ratchet", "--base", "main"], repo.dir)).toBe(1);
    vi.mocked(console.error).mockClear();
    expect(main(["ratchet", "--merge-base", "main"], repo.dir)).toBe(0);
    expect(out("error")).toBe("");
    const mergeBase = repo.git("merge-base", "HEAD", "main");
    expect(out("log")).toMatch(new RegExp(`merge base with main \\(${mergeBase.slice(0, 10)}`));
  });

  it("still fails when the change itself grows the baseline", () => {
    branchBehindMain();
    repo.write("oxlint-suppressions.json", suppressions(3));
    expect(main(["ratchet", "--merge-base", "main"], repo.dir)).toBe(1);
    expect(out("error")).toMatch(/no-console grew from 2 to 3/);
  });

  it("skips with a warning when <ref> is unknown or shares no history", () => {
    branchBehindMain();
    expect(main(["ratchet", "--merge-base", "origin/main"], repo.dir)).toBe(0);
    expect(out("warn")).toMatch(
      /^od-harness ratchet: skipped: cannot resolve origin\/main \(fetch it to enable the check\)/,
    );
    repo.git("checkout", "-q", "--orphan", "unrelated");
    repo.commit("unrelated root");
    vi.mocked(console.warn).mockClear();
    expect(main(["ratchet", "--merge-base", "main"], repo.dir)).toBe(0);
    expect(out("warn")).toMatch(
      /^od-harness ratchet: skipped: no merge base with main \(fetch more history to enable the check\)/,
    );
  });

  it("is a usage error together with --base, or without a value", () => {
    branchBehindMain();
    expect(main(["ratchet", "--base", "main", "--merge-base", "main"], repo.dir)).toBe(2);
    expect(out("error")).toMatch(/use --base or --merge-base, not both/);
    expect(main(["ratchet", "--merge-base"], repo.dir)).toBe(2);
    expect(main(["ratchet", "--merge-base= "], repo.dir)).toBe(2);
    expect(main(["ratchet"], repo.dir)).toBe(2);
    expect(out("error")).toMatch(/missing --base <ref> or --merge-base <ref>/);
  });
});
