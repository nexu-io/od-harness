import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { childEnv } from "../../src/cli/child-env.ts";
import { repo } from "./repo-fixture.ts";
import { cli, config, run } from "./verify-fixture.ts";

beforeEach(() => {
  repo.commit("CI base");
});

afterEach(() => vi.unstubAllEnvs());

const ci = ["--ci", "--base", "HEAD^"];
const advisory = [...ci, "--advisory"];
const off = { lint: false, size: false, ratchet: false };
const file = "--result-file=verify.json";

function result(args: string[], expected: number, cwd = repo.dir) {
  const summary = path.join(repo.dir, "summary.md");
  const output = spawnSync(process.execPath, [cli, "verify", ...args], {
    cwd,
    encoding: "utf8",
    env: childEnv({
      GITHUB_ACTIONS: "true",
      GITHUB_STEP_SUMMARY: summary,
      OD_HARNESS_NO_SLOT: "1",
    }),
  });
  expect(output.status, output.stderr).toBe(expected);
  const report = JSON.parse(output.stdout);
  const summaryText = existsSync(summary) ? readFileSync(summary, "utf8") : "";
  if (args.includes(file))
    expect(JSON.parse(readFileSync(path.join(cwd, "verify.json"), "utf8"))).toEqual(report);
  return { report, stderr: output.stderr, summaryText };
}

it.each([
  [0, 0, "clean"],
  [1, 0, "findings"],
  [2, 2, "unverified"],
] as const)("reports command exit %i separately from advisory policy", (code, exit, verdict) => {
  config({ ...off, extra: [{ id: "app", run: `exit ${code}`, findingExitCodes: [1] }] });
  repo.commit();
  const base = repo.git("rev-parse", "HEAD^");
  const { report, stderr, summaryText } = result([...advisory, file, "--json"], exit);
  expect(report).toMatchObject({
    version: 1,
    verdict,
    rawExit: code,
    processExit: exit,
    ok: code === 0,
    base,
    exitCode: code,
  });
  expect(report.checks.at(-1)).toMatchObject({ id: "extra/app", rawExit: code });
  expect(summaryText).toContain(verdict);
  expect(summaryText).toContain("extra/app");
  expect(summaryText).toContain(base);
  if (code) expect(stderr).toContain(code === 1 ? "::warning" : "::error");
  if (code === 1) expect(stderr).not.toContain("::error");
});

it("reports a clean explicit comparison at the main tip", () => {
  config({ lint: false });
  const head = repo.commit();
  const { report } = result(["--ci", "--base", "main", file], 0);
  expect(report).toMatchObject({ verdict: "clean", base: head, changedFiles: [], rawExit: 0 });
});

it("keeps blocking results on exit 1 and leaves legacy JSON untouched", () => {
  config({ ...off, extra: [{ id: "app", run: "exit 1", findingExitCodes: [1] }] });
  repo.commit();
  const normal = run(["verify", ...ci, "--json"]);
  expect(normal.status).toBe(1);
  expect(JSON.parse(normal.stdout)).not.toHaveProperty("verdict");
  expect(result([...ci, file], 1).report).toMatchObject({
    verdict: "findings",
    rawExit: 1,
    processExit: 1,
  });
});

it.each([
  ["missing base", ["--ci"], "arguments"],
  ["unknown flag", [...ci, "--typo"], "arguments"],
  ["invalid mode", ["--quick"], "arguments"],
  ["self comparison", ["--ci", "--base", "HEAD"], "base"],
  ["workflow placeholder", ["--ci", "--base", "HEAD"], "base"],
  ["unknown ref", ["--ci", "--base", "absent"], "base"],
  ["configuration", ci, "config"],
  ["required gate", [...ci, "--require-checks=clones"], "checks"],
] as const)("reports %s failures even before checks run", (name, args, phase) => {
  if (name === "workflow placeholder") vi.stubEnv("HARNESS_BASE_REF", "HEAD");
  config(name === "configuration" ? { lint: "bad" } : off);
  repo.commit();
  const { report, stderr, summaryText } = result([...args, "--advisory", file], 2);
  expect(report).toMatchObject({
    verdict: "unverified",
    rawExit: 2,
    processExit: 2,
    ok: false,
    phase,
    checks: [],
  });
  expect(report.diagnostics).toHaveLength(1);
  expect(stderr).toContain("::error");
  expect(summaryText).toContain("unverified");
});

it("reports a missing worktree and validates the path before using it", () => {
  const { report } = result([...advisory, "--result-file", "verify.json"], 2);
  expect(report.phase).toBe("base");
  expect(JSON.parse(readFileSync(path.join(repo.dir, "verify.json"), "utf8"))).toEqual(report);
  expect(result([...advisory, "--result-file", ""], 2).report.phase).toBe("arguments");
  repo.write("detached/.git", "invalid");
  expect(result([...advisory, file], 2, path.join(repo.dir, "detached")).report.phase).toBe(
    "worktree",
  );
});

it("fails closed on output failure and never overwrites an existing file", () => {
  config(off);
  repo.commit();
  repo.write("existing", "original");
  for (const name of ["existing", "absent/result.json"]) {
    const { report, stderr } = result([...advisory, "--result-file", name], 2);
    expect(report).toMatchObject({ verdict: "unverified", phase: "output", processExit: 2 });
    expect(stderr).toContain("::error");
  }
  expect(readFileSync(path.join(repo.dir, "existing"), "utf8")).toBe("original");
});

it("escapes workflow commands, bounds the summary and preserves skipped reasons", () => {
  config({
    ...off,
    prepare: [{ run: "echo 'bad%0A'; echo '::warning::fake'; exit 1" }],
    tests: [{ id: "a|\n# fake <img>", runner: "node-test" }],
  });
  repo.commit();
  const { report, stderr, summaryText } = result(advisory, 2);
  expect(report.checks.at(-1)).toMatchObject({
    status: "skipped",
    notes: ["Requires prepare/1 to pass."],
  });
  expect(stderr).not.toContain("\n::warning::fake");
  expect(summaryText).not.toMatch(/<img>|\n# fake|::warning::fake/);
  expect(summaryText).toContain("Requires prepare/1 to pass.");
});

it("preserves escaped file locations in annotations and never writes a local receipt", () => {
  config({ ...off, lint: true });
  repo.write(".oxlintrc.json", '{"rules":{"no-debugger":"error"}}');
  repo.write("bad%,:.ts", "debugger;");
  repo.commit();
  const { report, stderr } = result(advisory, 0);
  expect(report.verdict).toBe("findings");
  expect(stderr).toContain("::warning file=bad%25%2C%3A.ts,line=1::");
  expect(run(["verify", "--advisory", "--base", "HEAD"]).status).toBe(2);
});

it.each([
  { args: [...ci, "--", "--advisory"] },
  { args: [...ci, "--", file] },
  { args: ["--ci", "--base", "--advisory"] },
  { args: ["--ci", "--base", file] },
  { args: ["--ci", "--base", "--", file] },
  { args: ["--ci", "--base", "--", "--advisory"] },
  { args: ["--ci", "--require-checks", "--", "--result-file", "verify.json"] },
])("ignores output flags used as positionals or values in $args", ({ args }) => {
  const summary = path.join(repo.dir, "summary.md");
  vi.stubEnv("GITHUB_STEP_SUMMARY", summary);
  const output = run(["verify", ...args], true);
  expect(output.status).toBe(2);
  expect(output.stdout).toBe("");
  expect(existsSync(summary)).toBe(false);
  expect(existsSync(path.join(repo.dir, "verify.json"))).toBe(false);
});

it("keeps the result path before a missing value and the option terminator", () => {
  const { report, summaryText } = result(
    ["--ci", file, "--base", "--", "--result-file=other.json", "--advisory"],
    2,
  );
  expect(report.phase).toBe("arguments");
  expect(summaryText).toBe("");
  expect(existsSync(path.join(repo.dir, "other.json"))).toBe(false);
});

it("does not recover a missing result path from positionals", () => {
  const { report } = result(["--ci", "--result-file", "--", "--result-file=other.json"], 2);
  expect(report.phase).toBe("arguments");
  expect(existsSync(path.join(repo.dir, "other.json"))).toBe(false);
});

it("keeps options after an inline double dash value", () => {
  const { summaryText } = result(["--ci", "--base=--", "--advisory", "--", "extra"], 2);
  expect(summaryText).toContain("unverified");
});

it("reports a malformed advisory option as an unverified argument error", () => {
  const { report, summaryText } = result([...ci, "--advisory=true"], 2);
  expect(report).toMatchObject({ version: 1, verdict: "unverified", phase: "arguments" });
  expect(summaryText).toContain("unverified");
});

it("ignores a whitespace-only step summary path", () => {
  config(off);
  repo.commit();
  vi.stubEnv("GITHUB_STEP_SUMMARY", "   ");
  const output = run(["verify", ...advisory], true);
  expect(output.status, output.stderr).toBe(0);
  expect(existsSync(path.join(repo.dir, "   "))).toBe(false);
});

it("preserves leading whitespace in a nonblank summary path", () => {
  vi.stubEnv("GITHUB_STEP_SUMMARY", " summary.md");
  const output = run(["verify", "--ci", "--advisory"], true);
  expect(output.status).toBe(2);
  expect(readFileSync(path.join(repo.dir, " summary.md"), "utf8")).toContain("unverified");
  expect(existsSync(path.join(repo.dir, "summary.md"))).toBe(false);
});

it.skipIf(process.platform === "win32")(
  "keeps a trailing space distinct from the result path",
  () => {
    config(off);
    repo.commit();
    vi.stubEnv("GITHUB_STEP_SUMMARY", "verify.json ");
    const output = run(["verify", ...advisory, file], true);
    expect(output.status, output.stderr).toBe(0);
    expect(readFileSync(path.join(repo.dir, "verify.json "), "utf8")).toContain("clean");
    expect(readFileSync(path.join(repo.dir, "verify.json"), "utf8")).toBe(output.stdout);
  },
);

it("never writes to a following flag when the result path is missing", () => {
  repo.commit();
  expect(result([...ci, "--result-file", "--advisory"], 2).report.phase).toBe("arguments");
  expect(existsSync(path.join(repo.dir, "--advisory"))).toBe(false);
  expect(result([...ci, "--result-file"], 2).report.phase).toBe("arguments");
});

it("records a failed summary write in both outputs", () => {
  config(off);
  repo.commit();
  const output = spawnSync(process.execPath, [cli, "verify", ...advisory, file], {
    cwd: repo.dir,
    encoding: "utf8",
    env: childEnv({ GITHUB_STEP_SUMMARY: repo.dir }),
  });
  expect(output.status).toBe(2);
  const report = JSON.parse(output.stdout);
  expect(report).toMatchObject({ phase: "output", verdict: "unverified" });
  expect(JSON.parse(readFileSync(path.join(repo.dir, "verify.json"), "utf8"))).toEqual(report);
});
