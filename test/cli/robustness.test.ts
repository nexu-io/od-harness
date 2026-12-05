// Malformed baselines and unusual working trees: the CLI either handles them or exits 2 with one
// readable line, never a stack trace, and a baseline entry Oxlint never writes does not get past
// `ratchet`.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hidingTags, nodeShebangFiles } from "../../src/cli/hiding.ts";
import { main } from "../../src/cli/main.ts";
import { existsExactly } from "../../src/cli/moves.ts";
import { runSize } from "../../src/cli/size.ts";
import { createRepo, lines, type TempRepo } from "./repo.ts";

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

/** What the CLI printed on stderr, one string per call. */
const printed = (): string[] =>
  vi.mocked(console.error).mock.calls.map((c) => c.map(String).join(" "));

/** Exit code 2 and a single line on stderr that matches `pattern` (no usage text, no stack). */
function expectOneLine(argv: string[], cwd: string, pattern: RegExp): void {
  expect(main(argv, cwd), argv.join(" ")).toBe(2);
  const out = printed();
  expect(out, argv.join(" ")).toHaveLength(1);
  expect(out[0], argv.join(" ")).toMatch(pattern);
  expect(out[0], argv.join(" ")).not.toContain("\n");
}

const SUPPRESSIONS = "oxlint-suppressions.json";
const json = (value: unknown): string => JSON.stringify(value, null, 2);

describe("od-harness size", () => {
  it("exits 2 with one line when the size baseline is null", () => {
    repo.write("src/a.ts", lines(3));
    repo.write(".harness/size-baseline.json", "null\n");
    expectOneLine(
      ["size"],
      repo.dir,
      /^od-harness size: \.harness\/size-baseline\.json must look like \{"files": \{"path": lines\}\}/,
    );
  });

  it("does not count a symbolic link to a directory", () => {
    repo.write("lib/real.ts", lines(3));
    symlinkSync("lib", path.join(repo.dir, "src.js"));
    repo.commit();
    expect(repo.git("ls-files", "src.js")).toBe("src.js");
    const result = runSize({ cwd: repo.dir });
    expect(result.errors).toEqual([]);
    expect(result.checked).toBe(1);
    expect(main(["size"], repo.dir)).toBe(0);
  });

  it("does not count a submodule", () => {
    repo.write("src/a.ts", lines(3));
    const nested = path.join(repo.dir, "vendor/three.js");
    mkdirSync(nested, { recursive: true });
    const git = (...args: string[]): string =>
      execFileSync("git", args, { cwd: nested, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    const identity = ["-c", "user.email=t@example.invalid", "-c", "user.name=t"];
    git(...identity, "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "nested");
    repo.commit();
    expect(repo.git("ls-files", "-s", "vendor/three.js")).toMatch(/^160000 /);
    const result = runSize({ cwd: repo.dir });
    expect(result.errors).toEqual([]);
    expect(result.checked).toBe(1);
    expect(main(["size"], repo.dir)).toBe(0);
  });

  it("skips a tracked file whose directory was replaced by a file in the working tree", () => {
    repo.write("x/y.ts", lines(3));
    repo.write("src/a.ts", lines(3));
    repo.commit();
    rmSync(path.join(repo.dir, "x"), { recursive: true });
    repo.write("x", "not a directory\n");
    expect(repo.git("ls-files", "x/y.ts")).toBe("x/y.ts");
    expect(runSize({ cwd: repo.dir })).toMatchObject({ ok: true, checked: 1 });
  });

  it("names a baseline entry that is a symbolic link instead of calling it excluded", () => {
    repo.write("lib/real.ts", lines(900));
    symlinkSync("lib/real.ts", path.join(repo.dir, "link.ts"));
    repo.write(
      ".harness/size-baseline.json",
      json({ files: { "link.ts": 900, "lib/real.ts": 900 } }),
    );
    const result = runSize({ cwd: repo.dir });
    expect(result.errors.join("\n")).toMatch(
      /link\.ts: listed in .* but the file is not a regular file/,
    );
  });

  it("identifies a dangling symbolic link in the baseline as a non-regular file", () => {
    symlinkSync("missing.ts", path.join(repo.dir, "link.ts"));
    repo.write(".harness/size-baseline.json", json({ files: { "link.ts": 900 } }));
    repo.commit();
    expect(runSize({ cwd: repo.dir }).errors.join("\n")).toMatch(
      /link\.ts: listed in .* but the file is not a regular file/,
    );
  });
});

/** A symbolic link `name` that points to itself. */
const loop = (name: string): void => symlinkSync(name, path.join(repo.dir, name));

describe("a symbolic link that points to itself", () => {
  it("is not counted by size", () => {
    repo.write("src/a.ts", lines(3));
    loop("loop.ts");
    repo.commit();
    expect(repo.git("ls-files", "loop.ts")).toBe("loop.ts");
    expect(runSize({ cwd: repo.dir })).toMatchObject({ ok: true, checked: 1, errors: [] });
    expect(main(["size"], repo.dir)).toBe(0);
    expect(printed()).toEqual([]);
  });

  it("is named as not a regular file when the size baseline lists it", () => {
    repo.write("src/a.ts", lines(3));
    loop("loop.ts");
    repo.write(".harness/size-baseline.json", json({ files: { "loop.ts": 900 } }));
    expect(runSize({ cwd: repo.dir }).errors.join("\n")).toMatch(
      /loop\.ts: listed in .* but the file is not a regular file/,
    );
  });

  it.each([["clones"], ["unused"]])(
    "does not crash od-harness %s when a change adds one",
    (command) => {
      repo.write(
        "package.json",
        JSON.stringify({ name: "app", private: true, type: "module", main: "src/index.ts" }),
      );
      repo.write("src/index.ts", lines(20));
      const base = repo.commit("base");
      loop("loop.ts");
      repo.commit("loop");
      expect(main([command, "--base", base], repo.dir)).toBe(0);
      expect(printed()).toEqual([]);
    },
  );

  it("holds no file when baseline moves look inside it", () => {
    loop("loop");
    expect(existsExactly(repo.dir, "loop/a.ts")).toBe(false);
  });
});

describe("a file or directory that cannot be read", () => {
  // Permissions do not stop root.
  const asRoot = process.getuid?.() === 0;
  const locked: string[] = [];
  const lock = (file: string): void => {
    chmodSync(path.join(repo.dir, file), 0);
    locked.push(file);
  };
  afterEach(() => {
    for (const file of locked.splice(0)) chmodSync(path.join(repo.dir, file), 0o755);
  });

  it.skipIf(asRoot)("fails size with one line that names the file", () => {
    repo.write("src/a.ts", lines(3));
    repo.write("src/secret.ts", lines(3));
    repo.commit();
    lock("src/secret.ts");
    expectOneLine(["size"], repo.dir, /^od-harness size: EACCES: .*src\/secret\.ts/);
  });

  it.skipIf(asRoot)("fails baseline move with one line when a directory cannot be listed", () => {
    repo.write("d/a.ts", lines(3));
    repo.write(".harness/size-baseline.json", json({ files: { "d/a.ts": 900 } }));
    repo.commit();
    lock("d");
    expectOneLine(
      ["baseline", "move", "d/a.ts", "e/a.ts"],
      repo.dir,
      /^od-harness baseline move: EACCES: .*\/d'/,
    );
  });

  it.skipIf(asRoot)("fails the checks for hidden code instead of reading the file as empty", () => {
    repo.write("bin/tool", "#!/usr/bin/env node\n");
    repo.write("src/a.ts", "/** @public */\nexport const a = 1;\n");
    lock("bin/tool");
    lock("src/a.ts");
    expect(() => nodeShebangFiles(repo.dir, ["bin/tool"])).toThrow(/EACCES/);
    expect(() => hidingTags(repo.dir, new Map([["src/a.ts", [[1, 2]]]]))).toThrow(/EACCES/);
  });

  it.skipIf(asRoot)(
    "fails existsExactly instead of reading a directory it cannot list as empty",
    () => {
      repo.write("d/a.ts", lines(3));
      lock("d");
      expect(() => existsExactly(repo.dir, "d/a.ts")).toThrow(/EACCES/);
    },
  );

  it("fails size with one line when the size baseline is a directory", () => {
    repo.write("src/a.ts", lines(3));
    repo.write(".harness/size-baseline.json/x", "");
    expectOneLine(["size"], repo.dir, /^od-harness size: EISDIR: /);
  });
});

describe("od-harness ratchet", () => {
  it("exits 2 with one line when package.json is not valid JSON", () => {
    repo.write(
      "package.json",
      JSON.stringify({ devDependencies: { "@opendesignai/harness": "0.1.0" } }),
    );
    repo.commit();
    repo.write("package.json", "{ devDependencies: ");
    expectOneLine(
      ["ratchet", "--base", "HEAD"],
      repo.dir,
      /^od-harness ratchet: package\.json is not valid JSON/,
    );
  });

  it("exits 2 with one line when a file in the baseline maps to null", () => {
    repo.write("src/a.ts", "export const a = 1;\n");
    repo.write(SUPPRESSIONS, json({ "src/a.ts": { "no-console": { count: 1 } } }));
    repo.commit();
    repo.write(SUPPRESSIONS, json({ "src/a.ts": null }));
    expectOneLine(
      ["ratchet", "--base", "HEAD"],
      repo.dir,
      /^od-harness ratchet: oxlint-suppressions\.json: "src\/a\.ts" must map rule names to \{"count": n\}/,
    );
  });

  it("reports an entry for a new file also when its count is 0", () => {
    repo.write("src/a.ts", "export const a = 1;\n");
    repo.write(SUPPRESSIONS, json({ "src/a.ts": { "no-console": { count: 1 } } }));
    repo.commit();
    repo.write("src/new.ts", "export const n = 1;\n");
    repo.write(
      SUPPRESSIONS,
      json({
        "src/a.ts": { "no-console": { count: 1 } },
        "src/new.ts": { "no-debugger": { count: 0 } },
      }),
    );
    expect(main(["ratchet", "--base", "HEAD"], repo.dir)).toBe(1);
    expect(printed().join("\n")).toMatch(
      /suppresses violations in a file that .* does not have: src\/new\.ts \(no-debugger 0\)\. New files do not get a baseline/,
    );
  });

  it("reads null files and zero counts at the base as no entry, so they cannot loosen the check", () => {
    repo.write("src/a.ts", "export const a = 1;\n");
    repo.write(
      SUPPRESSIONS,
      json({ "src/a.ts": { "no-console": { count: 0 } }, "src/gone.ts": null }),
    );
    repo.commit();
    repo.write(SUPPRESSIONS, json({ "src/a.ts": { "no-console": { count: 1 } } }));
    expect(main(["ratchet", "--base", "HEAD"], repo.dir)).toBe(1);
    expect(printed().join("\n")).toMatch(/no-console grew from 0 to 1/);
  });
});

describe("errors in the repository, not in the command line", () => {
  it.each([
    [["ratchet", "--base", "no-such-ref"]],
    [["clones", "--base", "no-such-ref"]],
    [["unused", "--base", "no-such-ref"]],
    [["baseline", "move", "a.ts", "b.ts", "--base", "no-such-ref"]],
  ])("od-harness %j names an unknown base ref in one line", (argv) => {
    repo.write("a.ts", "export const a = 1;\n");
    repo.write(".harness/size-baseline.json", json({ files: { "a.ts": 900 } }));
    repo.commit();
    const command = argv[0] === "baseline" ? "baseline move" : argv[0];
    expectOneLine(
      argv,
      repo.dir,
      new RegExp(
        `^od-harness ${command}: cannot resolve base ref "no-such-ref"\\..*fetch-depth: 0`,
      ),
    );
  });

  it("keeps an unknown base ref containing a line break on one line", () => {
    repo.commit();
    expectOneLine(
      ["ratchet", "--base", "no\nsuch-ref"],
      repo.dir,
      /^od-harness ratchet: cannot resolve base ref "no\\nsuch-ref"\./,
    );
  });

  it.each([
    ["{ size: ", /is not valid JSON/],
    ["[]", /must be a JSON object/],
    ['{"size": []}', /"size" must be an object/],
    ['{"size": {"ignore": "x"}}', /size\.ignore must be an array of path patterns/],
  ])("od-harness size reports .harness/config.json %s in one line", (text, pattern) => {
    repo.write("src/a.ts", lines(3));
    repo.write(".harness/config.json", text);
    expectOneLine(
      ["size"],
      repo.dir,
      new RegExp(`^od-harness: \\.harness/config\\.json.*${pattern.source}`),
    );
  });

  it("prints the usage text after a usage error", () => {
    repo.commit();
    expect(main(["ratchet", "--base", "HEAD", "--merge-base", "HEAD"], repo.dir)).toBe(2);
    expect(printed().join("\n")).toMatch(
      /^od-harness: use --base or --merge-base, not both\n\nUsage: /,
    );
  });
});

describe("outside a git repository", () => {
  let dir: string;
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(path.join(tmpdir(), "od-harness-nogit-")));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it.each([
    [["size"]],
    [["ratchet", "--base", "HEAD"]],
    [["clones", "--base", "HEAD"]],
    [["unused", "--base", "HEAD"]],
    [["baseline", "move", "a.ts", "b.ts"]],
  ])("od-harness %j exits 2 with one line", (argv) => {
    const command = argv[0] === "baseline" ? "baseline move" : argv[0];
    expectOneLine(argv, dir, new RegExp(`^od-harness ${command}: not inside a git work tree`));
  });

  const gitDirectory =
    /^od-harness size: not inside a git work tree \(in a \.git directory or a bare repository\)\. Run od-harness from the root of a git checkout\.$/;

  it("says so in one line inside the .git directory of a repository", () => {
    repo.commit();
    expectOneLine(["size"], path.join(repo.dir, ".git"), gitDirectory);
  });

  it("says so in one line inside a bare repository", () => {
    execFileSync("git", ["init", "-q", "--bare", "bare.git"], { cwd: dir });
    expectOneLine(["size"], path.join(dir, "bare.git"), gitDirectory);
  });
});
