import { readFileSync, symlinkSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { repo } from "./repo-fixture.ts";
import { run, verify } from "./verify-fixture.ts";

const file = "oxlint-suppressions.json";
const refresh = ["baseline", "refresh"];
const hint =
  "Unused suppressions. Run `od-harness baseline refresh` in a clean working tree and review the diff.";
const config = JSON.stringify({
  rules: { "no-debugger": "error", "no-alert": "off" },
  options: { reportUnusedDisableDirectives: "error" },
});

function drift(): void {
  repo.write(".oxlintrc.json", config);
  repo.write("legacy.ts", "debugger;\ndebugger;\n");
  repo.write(file, '{"legacy.ts":{"no-debugger":{"count":2}}}');
  repo.commit("freeze two violations");
  repo.write("legacy.ts", "debugger;\n");
  repo.commit("fix one on main without pruning");
  repo.git("switch", "-qc", "feature");
  repo.write("other.ts", "export const other = 1;\n");
  repo.commit("unrelated change");
}

it("passes unrelated CI with a note and no error annotation for drift alone", () => {
  drift();
  const args = ["--ci", "--base", "main"];
  const report = verify([...args, "--json"], 0);
  expect(report.changedFiles).toEqual(["other.ts"]);
  expect(report.diagnostics).toEqual([]);
  expect(report.checks.find((check) => check.id === "lint")).toMatchObject({
    status: "passed",
    notes: [hint],
    diagnostics: [],
  });
  const github = run(["verify", ...args, "--format", "github"]);
  expect(github.status).toBe(0);
  expect(github.stderr).toBe(`::notice title=oxlint::${hint}\n`);
  expect(repo.git("status", "--porcelain")).toBe("");
});

it("shows local drift as a note but still fails new errors alongside drift", () => {
  drift();
  repo.write("legacy.ts", "debugger;\nexport const x = 2;\n");
  const local = run(["verify", "--base", "main"]);
  expect(local.status).toBe(0);
  expect(local.stdout).toContain(hint);
  repo.write("other.ts", "debugger;\n");
  for (const mode of [[], ["--ci"]]) {
    const report = verify([...mode, "--base", "main", "--json"], 1);
    expect(report.diagnostics).toContainEqual(
      expect.objectContaining({
        file: "other.ts",
        line: 1,
        rule: "eslint/no-debugger",
        isNew: true,
      }),
    );
  }
  repo.commit();
  const result = run(refresh);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("other.ts:1:1 [eslint(no-debugger)]");
  expect(repo.git("status", "--porcelain")).toBe("");
});

it("prunes counts, preserves live debt and changes only the baseline", () => {
  drift();
  const result = run(refresh);
  expect(result.status).toBe(0);
  expect(result.stdout).toBe(
    `od-harness baseline refresh: ${file}: +0 -1 suppressions\nod-harness baseline refresh: OK\n`,
  );
  expect(repo.git("diff", "--name-only")).toBe(file);
  expect(JSON.parse(readFileSync(path.join(repo.dir, file), "utf8"))).toEqual({
    "legacy.ts": { "no-debugger": { count: 1 } },
  });
  repo.commit();
  const again = run(refresh);
  expect(again.status).toBe(0);
  expect(again.stdout).toContain("+0 -0 suppressions");
  expect(repo.git("status", "--porcelain")).toBe("");
  repo.remove("legacy.ts");
  repo.commit();
  expect(run(refresh).status).toBe(0);
  expect(readFileSync(path.join(repo.dir, file), "utf8")).toBe("{}");
});

it("locates unused directives before adoption and leaves source and baseline alone", () => {
  repo.write(".oxlintrc.json", config);
  repo.write("legacy.ts", "// eslint-disable-next-line no-alert\nexport const x = 1;\n");
  repo.commit();
  const result = run(refresh);
  expect(result.status).toBe(1);
  expect(result.stderr).toBe(
    "od-harness baseline refresh: FAILED\n  legacy.ts:1:1 Unused eslint-disable directive (no problems were reported). Remove the unused rule name or the entire unused comment, then rerun Oxlint.\n",
  );
  expect(repo.git("status", "--porcelain")).toBe("");
  repo.write("legacy.ts", "export const x = 1;\n");
  repo.commit();
  expect(run(refresh).status).toBe(0);
  expect(repo.git("status", "--porcelain")).toBe("");
});

it.each(["untracked", "unstaged", "staged"])("rejects %s changes before pruning", (state) => {
  drift();
  repo.write(state === "untracked" ? "new.ts" : "other.ts", "export {};\n");
  if (state === "staged") repo.stage("other.ts");
  const result = run(refresh);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Commit or stash staged, unstaged and untracked changes");
  expect(repo.git("diff", "--", file)).toBe("");
});

it("rejects source aliases and unknown flags", () => {
  repo.write("source.json", "{}");
  symlinkSync("source.json", path.join(repo.dir, file));
  repo.commit();
  const result = run(refresh);
  expect(result.status).toBe(2);
  expect(result.stderr).toContain("must be a regular file without links");
  expect(run([...refresh, "--fix"]).status).toBe(2);
});
