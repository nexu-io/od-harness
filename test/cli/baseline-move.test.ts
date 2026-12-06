import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runBaselineMove } from "../../src/cli/baseline-move.ts";
import { UsageError } from "../../src/cli/git.ts";
import { main } from "../../src/cli/main.ts";
import { runRatchet } from "../../src/cli/ratchet.ts";
import { runSize } from "../../src/cli/size.ts";
import { createRepo, lines, type TempRepo } from "./repo.ts";

let repo: TempRepo;
beforeEach(() => {
  repo = createRepo();
});
afterEach(() => {
  repo.cleanup();
  vi.restoreAllMocks();
});

const read = (file: string): string => readFileSync(path.join(repo.dir, file), "utf8");
const json = (file: string): unknown => JSON.parse(read(file));
/** Untracked files: the command never adds one, it only rewrites the baselines. */
const untracked = (): string => repo.git("ls-files", "--others", "--exclude-standard");

function setup(): string {
  repo.write("src/game/a.ts", lines(900));
  repo.write("src/game/sub/b.ts", "b\n");
  repo.write("src/shell.ts", "s\n");
  repo.write(".oxlintrc.json", "{}\n");
  repo.write(
    "package.json",
    JSON.stringify({ devDependencies: { "@opendesignai/harness": "0.1.0" } }),
  );
  repo.write(
    "oxlint-suppressions.json",
    JSON.stringify({
      "src/game/a.ts": { "od/no-raw-storage": { count: 3 } },
      "src/game/sub/b.ts": { "od/no-raw-fetch": { count: 1 }, "od/no-cjk-literal": { count: 2 } },
      "src/shell.ts": { "od/no-raw-storage": { count: 1 } },
    }),
  );
  repo.write(".harness/size-baseline.json", JSON.stringify({ files: { "src/game/a.ts": 900 } }));
  return repo.commit("base");
}

describe("od-harness baseline move", () => {
  it("moves a directory's entries in lint suppressions and keeps the totals", () => {
    const base = setup();
    repo.move("src/game", "packages/game/src");
    const result = runBaselineMove({ cwd: repo.dir, from: "src/game/", to: "./packages/game/src" });
    expect(result).toMatchObject({ ok: true, errors: [] });
    expect(result.notes.join("\n")).toMatch(
      /oxlint-suppressions\.json: moved 2 entries, totals unchanged: src\/game\/a\.ts → packages\/game\/src\/a\.ts \(od\/no-raw-storage 3\)/,
    );
    expect(json("oxlint-suppressions.json")).toEqual({
      "packages/game/src/a.ts": { "od/no-raw-storage": { count: 3 } },
      "packages/game/src/sub/b.ts": {
        "od/no-cjk-literal": { count: 2 },
        "od/no-raw-fetch": { count: 1 },
      },
      "src/shell.ts": { "od/no-raw-storage": { count: 1 } },
    });
    // Written as Oxlint writes it: sorted keys, two spaces, no final newline.
    expect(read("oxlint-suppressions.json")).toMatch(/^\{\n {2}"packages\/game\/src\/a\.ts"/);
    expect(read("oxlint-suppressions.json").endsWith("}")).toBe(true);
    expect(json(".harness/size-baseline.json")).toEqual({
      files: { "src/game/a.ts": 900 },
    });
    expect(untracked()).toBe("");
    expect(runSize({ cwd: repo.dir, base }).ok).toBe(true);
    repo.commit("move");
    const ratchet = runRatchet({ cwd: repo.dir, base });
    expect(ratchet).toMatchObject({ ok: true, errors: [] });
    expect(ratchet.notes.join("\n")).toMatch(
      /packages\/game\/src\/a\.ts: baseline entry moved from src\/game\/a\.ts \(git sees the rename\)/,
    );
  });

  it("moves a single staged file and writes nothing but the baselines", () => {
    setup();
    repo.move("src/shell.ts", "src/app-shell.ts");
    const result = runBaselineMove({ cwd: repo.dir, from: "src/shell.ts", to: "src/app-shell.ts" });
    expect(result).toMatchObject({ ok: true, errors: [] });
    expect(Object.keys(json("oxlint-suppressions.json") as object)).toEqual([
      "src/app-shell.ts",
      "src/game/a.ts",
      "src/game/sub/b.ts",
    ]);
    expect(untracked()).toBe("");
    // Only the baseline that has an entry under <from> changed.
    expect(repo.git("diff", "--name-only")).toBe("oxlint-suppressions.json");
  });

  it("follows edited and renamed files however many the move has (no rename limit)", () => {
    setup();
    repo.git("config", "diff.renameLimit", "1");
    repo.remove("src/game/a.ts");
    repo.remove("src/game/sub/b.ts");
    // Both files change name and content, so only git's exhaustive rename detection pairs them,
    // which diff.renameLimit=1 would skip without -l0.
    repo.write("src/core/alpha.ts", `// moved\n${lines(900)}`);
    repo.write("src/core/sub/beta.ts", "b\n// moved\n");
    repo.stage("src/game", "src/core");
    const a = runBaselineMove({ cwd: repo.dir, from: "src/game/a.ts", to: "src/core/alpha.ts" });
    expect(a).toMatchObject({ ok: true, errors: [] });
    expect(Object.keys(json("oxlint-suppressions.json") as object)).toContain("src/core/alpha.ts");
    expect(json(".harness/size-baseline.json")).toEqual({ files: { "src/game/a.ts": 900 } });
  });

  it("refuses while the old files still exist, and writes nothing", () => {
    setup();
    repo.write("packages/game/src/a.ts", lines(900));
    repo.write("packages/game/src/sub/b.ts", "b\n");
    const before = read("oxlint-suppressions.json");
    const others = untracked();
    const result = runBaselineMove({ cwd: repo.dir, from: "src/game", to: "packages/game/src" });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(
      /^src\/game\/a\.ts, src\/game\/sub\/b\.ts still exist\. A baseline move follows files that were moved; .* Fix: move the files first \(`git mv src\/game packages\/game\/src`\)/,
    );
    expect(read("oxlint-suppressions.json")).toBe(before);
    expect(untracked()).toBe(others);
  });

  it("refuses when the new path does not exist or already has entries", () => {
    setup();
    repo.remove("src/game/sub/b.ts");
    const missing = runBaselineMove({ cwd: repo.dir, from: "src/game/sub/b.ts", to: "src/b.ts" });
    expect(missing.errors[0]).toMatch(/^src\/b\.ts does not exist\. <to> is the new path/);
    repo.write("src/b.ts", "b\n");
    repo.remove("src/shell.ts");
    const taken = runBaselineMove({ cwd: repo.dir, from: "src/shell.ts", to: "src/game/a.ts" });
    expect(taken.errors.join("\n")).toMatch(
      /already in the baseline: oxlint-suppressions\.json: src\/game\/a\.ts/,
    );
  });

  it("refuses a new file that does not correspond to the old one, and writes nothing", () => {
    setup();
    repo.remove("src/shell.ts");
    repo.write("src/feature/new.ts", 'export const token = localStorage.getItem("token");\n');
    repo.stage("src/shell.ts", "src/feature/new.ts");
    const before = read("oxlint-suppressions.json");
    const result = runBaselineMove({
      cwd: repo.dir,
      from: "src/shell.ts",
      to: "src/feature/new.ts",
    });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(
      /^git does not see this new file as a rename of its old one \(`git diff -M30% -l0 HEAD`, at least 30% similarity\): src\/shell\.ts → src\/feature\/new\.ts\. .*Fix: stage the move .*not a move: the old debt is gone with the old file/,
    );
    expect(read("oxlint-suppressions.json")).toBe(before);
    expect(untracked()).toBe("");
  });

  it("refuses a move that is not staged and writes nothing; accepts it once staged or with --base", () => {
    setup();
    repo.remove("src/game/a.ts");
    repo.write("src/core/a.ts", lines(900));
    const options = { cwd: repo.dir, from: "src/game/a.ts", to: "src/core/a.ts" };
    const before = [read("oxlint-suppressions.json"), read(".harness/size-baseline.json")];
    expect(runBaselineMove(options).errors[0]).toMatch(
      /^git does not see this new file as a rename/,
    );
    expect([read("oxlint-suppressions.json"), read(".harness/size-baseline.json")]).toEqual(before);
    expect(untracked()).toBe("src/core/a.ts");
    repo.stage("src/game/a.ts", "src/core/a.ts");
    expect(runBaselineMove(options)).toMatchObject({ ok: true, errors: [] });
    repo.git("checkout", "--", "oxlint-suppressions.json", ".harness/size-baseline.json");
    const head = repo.commit("move committed before the baselines");
    expect(runBaselineMove(options).errors[0]).toMatch(/`git diff -M30% -l0 HEAD`/);
    expect(runBaselineMove({ ...options, base: `${head}~1` })).toMatchObject({ ok: true });
  });

  it("refuses a move that git pairs with another old file", () => {
    setup();
    // Both old files are removed; the one new file is a copy of src/shell.ts, not of src/game/a.ts.
    repo.remove("src/game/a.ts");
    repo.remove("src/shell.ts");
    repo.write("src/core/a.ts", "s\n");
    repo.stage("src/game/a.ts", "src/shell.ts", "src/core/a.ts");
    const result = runBaselineMove({ cwd: repo.dir, from: "src/game/a.ts", to: "src/core/a.ts" });
    expect(result.errors[0]).toMatch(
      /src\/game\/a\.ts → src\/core\/a\.ts \(git pairs it with src\/shell\.ts\)/,
    );
  });

  it("follows a case-only rename", () => {
    setup();
    repo.move("src/shell.ts", "src/Shell.ts");
    const result = runBaselineMove({ cwd: repo.dir, from: "src/shell.ts", to: "src/Shell.ts" });
    expect(result).toMatchObject({ ok: true, errors: [] });
    expect(Object.keys(json("oxlint-suppressions.json") as object)).toContain("src/Shell.ts");
  });

  it("reports a successful no-op with a spelling hint when no entries match <from>", () => {
    setup();
    repo.move("src/shell.ts", "src/app-shell.ts");
    const before = read("oxlint-suppressions.json");
    const stdout = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const stderr = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(main(["baseline", "move", "src/shel.ts", "src/app-shell.ts"], repo.dir)).toBe(0);
    expect(stdout.mock.calls).toEqual([
      [
        'od-harness baseline move: OK (No entries in "oxlint-suppressions.json" under "src/shel.ts". Check the spelling of <from> against the baseline keys.)',
      ],
    ]);
    expect(stderr).not.toHaveBeenCalled();
    expect(read("oxlint-suppressions.json")).toBe(before);
  });

  it("rejects paths outside the working directory and overlapping paths", () => {
    setup();
    for (const [from, to] of [
      ["/etc/passwd", "src/x.ts"],
      ["src/game", "../elsewhere"],
      ["src/../../x", "src/y"],
      ["src/game", "src/game/inner"],
      ["src/game", "src/game/"],
    ] as const) {
      expect(() => runBaselineMove({ cwd: repo.dir, from, to }), `${from} → ${to}`).toThrow(
        UsageError,
      );
    }
  });

  it("reports a successful no-op in one line when the suppressions file is absent", () => {
    repo.write("src/a.ts", "a\n");
    repo.commit();
    repo.move("src/a.ts", "src/b.ts");
    const stdout = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const stderr = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(main(["baseline", "move", "src/a.ts", "src/b.ts"], repo.dir)).toBe(0);
    expect(stdout.mock.calls).toEqual([
      [
        'od-harness baseline move: OK ("oxlint-suppressions.json" is absent. Nothing to move. Size follows Git renames automatically.)',
      ],
    ]);
    expect(stderr).not.toHaveBeenCalled();
    expect(existsSync(path.join(repo.dir, "oxlint-suppressions.json"))).toBe(false);
  });
});
