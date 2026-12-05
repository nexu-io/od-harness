import { symlinkSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../../src/cli/main.ts";
import { createRepo, type TempRepo } from "./repo.ts";

let repo: TempRepo;
beforeEach(() => {
  repo = createRepo();
  vi.stubEnv("GITHUB_ACTIONS", undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  repo.cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("od-harness lint-scope", () => {
  it.each([
    ".oxlintrc.jsonc",
    ".oxlintrc",
    "apps/shell/.oxlintrc.json",
    "apps/shell/.oxlintrc.json.backup",
    "apps/shell/oxlint.config.ts",
    "oxlint.config.mjs",
  ])("rejects an alternate lint configuration at %s", (file) => {
    repo.write(".oxlintrc.json", "{}\n");
    repo.write(file, "{}\n");
    repo.commit();

    expect(main(["lint-scope"], repo.dir)).toBe(1);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining(`${JSON.stringify(file)}: Violation:`),
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringMatching(/Fix: .* Exemption: .*\.oxlintrc\.json.* Docs: .*#lint-scope/),
    );
  });

  it.each([".eslintignore", "apps/shell/.eslintignore"])("rejects %s", (file) => {
    repo.write(file, "src/\n");
    repo.commit();

    expect(main(["lint-scope"], repo.dir)).toBe(1);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining(`${JSON.stringify(file)}: Violation: .eslintignore`),
    );
  });

  it("rejects a tracked file matched by a newly added ignore rule", () => {
    repo.write("src/with space.ts", "export const value = 1;\n");
    repo.commit();
    repo.write(".gitignore", "src/\n");
    repo.commit();

    expect(main(["lint-scope"], repo.dir)).toBe(1);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringMatching(/"src\/with space\.ts": Violation: .*tracked.* Fix: .*check-ignore/),
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringMatching(
        /Exemption: Git ignore rules cannot exempt tracked files\..*remove the Git ignore match.*repository owner.*ignorePatterns.*root \.oxlintrc\.json.*Document the reason/,
      ),
    );
  });

  it("accepts an alternate config and an ignored tracked file removed without staging", () => {
    repo.write("src/.oxlintrc.json", "{}\n");
    repo.write("dist/output.js", "export const value = 1;\n");
    repo.commit();
    repo.write(".gitignore", "dist/\n");
    repo.commit();
    repo.remove("src/.oxlintrc.json");
    repo.remove("dist/output.js");

    expect(main(["lint-scope"], repo.dir)).toBe(0);
    expect(console.error).not.toHaveBeenCalled();
  });

  it("rejects a dangling symlink at an alternate config path", () => {
    repo.write("src/keep.ts", "export const value = 1;\n");
    symlinkSync("missing.json", path.join(repo.dir, "src/.oxlintrc.json"));
    repo.commit();

    expect(main(["lint-scope"], repo.dir)).toBe(1);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('"src/.oxlintrc.json": Violation:'),
    );
  });

  it("accepts the root config, regular files, and ignored untracked artifacts", () => {
    repo.write(".oxlintrc.json", "{}\n");
    repo.write("docs/oxlintrc.md", "Lint setup\n");
    repo.write("src/keep.ts", "export const value = 1;\n");
    repo.write(".gitignore", "build/\nsrc/*.ts\n!src/keep.ts\n");
    repo.write("build/.oxlintrc.json", "{}\n");
    repo.write("build/generated.ts", "export const generated = 1;\n");
    repo.commit();

    expect(main(["lint-scope"], repo.dir)).toBe(0);
    expect(console.error).not.toHaveBeenCalled();
  });

  it("checks the whole repository when run from a package directory", () => {
    repo.write(".oxlintrc.json", "{}\n");
    repo.write("packages/checked/index.ts", "export const value = 1;\n");
    repo.write("packages/other/.oxlintrc.json", "{}\n");
    repo.commit();

    expect(main(["lint-scope"], path.join(repo.dir, "packages/checked"))).toBe(1);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('"packages/other/.oxlintrc.json": Violation:'),
    );
    expect(console.error).not.toHaveBeenCalledWith(expect.stringMatching(/^::error /));
  });

  it("annotates each offending path on GitHub Actions and escapes path properties", () => {
    vi.stubEnv("GITHUB_ACTIONS", "true");
    repo.write("a,%/src.ts", "export const value = 1;\n");
    repo.write("packages/shell/.oxlintrc.json", "{}\n");
    repo.write(".eslintignore", "src/\n");
    repo.commit();
    repo.write(".gitignore", "a,%/\n");

    expect(main(["lint-scope"], repo.dir)).toBe(1);
    for (const file of ["a%2C%25/src.ts", "packages/shell/.oxlintrc.json", ".eslintignore"]) {
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining(`::error file=${file},line=1::Violation:`),
      );
    }
  });
});
