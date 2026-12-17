import { readFileSync, renameSync, symlinkSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { repo } from "./repo-fixture.ts";
import { run, verify } from "./verify-fixture.ts";

const file = "oxlint-suppressions.json";
const refresh = ["baseline", "refresh"];
const hint =
  "Baseline slack remains. Run `od-harness baseline refresh` in a clean working tree and review the diff.";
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
    notes: [`Warning: 1 unused suppression. ${hint}`],
    diagnostics: [],
  });
  const github = run(["verify", ...args, "--format", "github"]);
  expect(github.status).toBe(0);
  expect(github.stderr).toBe(`::warning title=oxlint::Warning: 1 unused suppression. ${hint}\n`);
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

it("blocks unused capacity on the fixing PR before a second PR can refill it", () => {
  drift();
  const ci = ["--ci", "--base", "main^", "--json"];
  const args = [...ci, "--baseline-slack", "error"];
  const strict = ["--strict-checks", "--require-checks=lint"];
  expect(verify([...args, ...strict], 1).diagnostics[0]?.kind).toBe("baseline-slack");
  expect(verify([...ci, ...strict], 0).ok).toBe(true);
  const lint = verify(args, 1).checks.find((check) => check.id === "lint");
  expect(lint?.status).toBe("failed");
  expect(lint?.diagnostics).toContainEqual(
    expect.objectContaining({ file, message: expect.stringContaining("Baseline slack") }),
  );
  expect(repo.git("status", "--porcelain")).toBe("");
  expect(run(refresh).status).toBe(0);
  repo.commit("include the pruned baseline with the fix");
  expect(verify(args, 0).ok).toBe(true);
  repo.write("legacy.ts", "debugger;\nexport const other = 1;\ndebugger;\n");
  expect(verify(["--ci", "--base", "HEAD", "--json"], 1).diagnostics).toContainEqual(
    expect.objectContaining({ file: "legacy.ts", isNew: true, line: 3 }),
  );
});

it("keeps slack separate from real findings in JSON and GitHub output", () => {
  drift();
  repo.write("other.ts", "debugger;\n");
  const args = ["--ci", "--base", "main"];
  const report = verify([...args, "--json"], 1);
  expect(report.checks.find((check) => check.id === "lint")?.notes).toEqual([`Warning: ${hint}`]);
  expect(report.diagnostics.map((item) => item.file)).toEqual(["other.ts"]);
  const github = run(["verify", ...args, "--format", "github"]);
  expect(github.stderr).toContain("::error file=other.ts");
  expect(github.stderr).toContain("::warning title=oxlint::");
  expect(github.stderr).not.toContain("::error title=oxlint::There are suppressions");
});

it("rejects unsupported slack policies and cannot silently skip a requested CI check", () => {
  drift();
  expect(run(["verify", "--baseline-slack", "error"]).status).toBe(2);
  const args = ["verify", "--ci", "--base", "HEAD", "--baseline-slack"];
  expect(run([...args, "invalid"]).status).toBe(2);
  expect(run([...args, "warn"]).status).toBe(0);
  repo.write(".harness/config.json", '{"verify":{"lint":false}}');
  expect(run([...args, "error"]).status).toBe(2);
});

it("checks dirty working files read-only and detects deleted entries even at zero", () => {
  drift();
  repo.write("legacy.ts", "export {};\n");
  const check = run([...refresh, "--check"]);
  expect(check.status).toBe(1);
  expect(check.stderr).toContain("2 unused suppressions");
  expect(repo.git("diff", "--name-only")).toBe("legacy.ts");
  repo.write(file, '{"deleted.ts":{"no-debugger":{"count":0}}}');
  repo.commit();
  expect(run([...refresh, "--check"]).status).toBe(1);
  expect(repo.git("status", "--porcelain")).toBe("");
  expect(run(refresh).status).toBe(0);
  expect(readFileSync(path.join(repo.dir, file), "utf8")).toBe("{}");
  expect(run([...refresh, "--check"]).status).toBe(0);
});

it("keeps compact formatting and the trailing newline when no counts or entries change", () => {
  drift();
  repo.write(file, '{"legacy.ts":{"no-debugger":{"count":1}}}\n');
  repo.commit();
  expect(run(refresh).status).toBe(0);
  expect(repo.git("status", "--porcelain")).toBe("");
});

it("distinguishes an absent baseline after preflight", () => {
  repo.write("valid.ts", "export {};\n");
  repo.commit();
  for (const args of [refresh, [...refresh, "--check"]]) {
    const result = run(args);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("no oxlint-suppressions.json present");
    expect(result.stdout).not.toContain("+0 -0");
  }
  expect(repo.git("status", "--porcelain")).toBe("");
});

it.each([
  ["failed", "{}", "process.exit(2)"],
  ["malformed", "{", ""],
  ["increased", '{"legacy.ts":{"no-debugger":{"count":3}}}', ""],
  ["reassigned", '{"other.ts":{"no-debugger":{"count":1}}}', ""],
])("discards %s prune output", (_reason, output, exit) => {
  drift();
  repo.write("node_modules/oxlint/package.json", '{"name":"oxlint"}');
  repo.write(
    "node_modules/oxlint/bin/oxlint",
    `
if (process.argv.includes("--prune-suppressions")) {
  require("node:fs").writeFileSync("oxlint-suppressions.json", ${JSON.stringify(output)});
  ${exit}
}`,
  );
  repo.commit();
  expect(run(refresh).status).toBe(2);
  expect(repo.git("status", "--porcelain")).toBe("");
});

it("prints standalone refresh help outside Git and rejects mixed arguments", () => {
  expect(run([...refresh, "--check", "--help"]).status).toBe(2);
  renameSync(path.join(repo.dir, ".git"), path.join(repo.dir, "hidden"));
  const result = run([...refresh, "--help"]);
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("Usage: od-harness baseline refresh [--check]");
});

it("does not replace a concurrently edited baseline with a successful prune", () => {
  drift();
  repo.write("node_modules/oxlint/package.json", '{"name":"oxlint"}');
  repo.write(
    "node_modules/oxlint/bin/oxlint",
    `if (process.argv.includes("--prune-suppressions")) {
      const fs = require("node:fs");
      fs.writeFileSync("oxlint-suppressions.json", "{}");
      fs.writeFileSync(${JSON.stringify(path.join(repo.dir, file))}, "{}\\n");
    }`,
  );
  repo.commit();
  expect(run(refresh).status).toBe(2);
  expect(readFileSync(path.join(repo.dir, file), "utf8")).toBe("{}\n");
});

it("keeps the selected slack policy when an isolated count fails", () => {
  drift();
  repo.write("node_modules/oxlint/package.json", '{"name":"oxlint"}');
  repo.write(
    "node_modules/oxlint/bin/oxlint",
    `if (process.argv.includes("--prune-suppressions")) process.exit(2);
     console.log(JSON.stringify({diagnostics: [{
       filename: "", labels: [], message: "There are suppressions that do not occur anymore.",
       help: "Run \`oxlint --prune-suppressions\` to remove unused suppressions."
     }]}));
     process.exit(1);`,
  );
  repo.commit();
  const args = ["--ci", "--base", "HEAD", "--json"];
  expect(verify(args, 0).checks.find((check) => check.id === "lint")?.notes?.[0]).toContain(
    "Count unavailable",
  );
  expect(verify([...args, "--baseline-slack", "error"], 1).diagnostics[0]?.kind).toBe(
    "baseline-slack",
  );
  expect(repo.git("status", "--porcelain")).toBe("");
});
