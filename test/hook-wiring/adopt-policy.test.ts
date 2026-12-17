import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateShellCommand } from "../../src/hook/rules/evaluate.ts";
import { ALL_AGENTS } from "../../src/hook/types.ts";
import { bash, decision, git, hooks, invoke, root, write } from "./runtime-fixture.ts";

const baseline = "oxlint-suppressions.json";
const commands = [
  "od-harness adopt",
  "pnpm exec od-harness adopt --preset base",
  "npm exec -- od-harness adopt",
  "npx od-harness adopt",
  "yarn od-harness adopt",
  "pnpm od-harness adopt",
  "npx --no-install @opendesignai/harness adopt",
  "npx @opendesignai/harness adopt",
  "npm exec -- @opendesignai/harness adopt",
  "pnpm dlx @opendesignai/harness adopt",
  "yarn dlx @opendesignai/harness@latest adopt",
  "bunx @opendesignai/harness@0.8.0-alpha.1 adopt",
];

describe.each(ALL_AGENTS)("%s adopt preflight", (agent) => {
  it.each(commands)("selects the rule from the baseline in the target tree for %s", (command) => {
    const evaluate = () =>
      evaluateShellCommand(command, { agent, repoRoot: root, cwd: root }).verdict;
    expect(evaluate()).toMatchObject({ ruleId: "write-baseline", decision: "deny" });
    write(baseline, "{}");
    expect(evaluate()).toMatchObject({
      ruleId: "harness-regen",
      decision: agent === "cc" ? "ask" : "allow-with-notice",
    });
  });

  it.each(["advisory", "enforce"])("guards creation with installed hooks in %s mode", (mode) => {
    hooks({ mode });
    rmSync(path.join(root, ".oxlintrc.json"));
    const run = (command: string) => invoke(agent, "pre-bash", bash(agent, command));
    expect(decision(run("oxlint --suppress-all"))).toBe("deny");
    const denied = run("od-harness adopt");
    expect(decision(denied)).toBe("deny");
    expect(JSON.stringify(denied.output)).toContain(baseline);
    write(baseline, "{}");
    const existing = run("pnpm exec od-harness adopt --preset base");
    expect(decision(existing)).toBe(agent === "cc" ? "ask" : "allow");
    expect(JSON.stringify(existing.output)).toContain("configuration");
  });
});

const rule = (command: string) =>
  evaluateShellCommand(command, { agent: "codex", cwd: root, repoRoot: root }).verdict.ruleId;

it("checks the Git root for nested calls and keeps ambiguous targets protected", () => {
  write("src/" + baseline, "{}");
  expect(rule("pnpm -C src exec od-harness adopt")).toBe("write-baseline");
  mkdirSync(path.join(root, baseline));
  expect(rule("od-harness adopt")).toBe("write-baseline");
  rmSync(path.join(root, baseline), { recursive: true });
  write(baseline, "{}");
  expect(rule("pnpm -C src exec od-harness adopt")).toBe("harness-regen");
  expect(rule('cd "$TARGET" && od-harness adopt')).toBe("write-baseline");
  expect(rule("node prepare.js && od-harness adopt")).toBe("write-baseline");
  expect(rule("od-harness --help")).toBe("allow");
});

const opaque = [
  String.raw`cmd /c "npx \"@opendesignai/harness\" \"adopt\""`,
  'powershell -Command "od-harness adopt"',
  'pwsh -c "od-harness adopt"',
  'cmd /c "od-harness adopt"',
  'bash -c "od-harness adopt $EXTRA"',
  'eval "od-harness adopt $EXTRA"',
  'env --chdir="$DIR" od-harness adopt',
  'pwsh -c "npx @opendesignai/harness@latest   adopt"',
  "cmd /c \"od-harness.cmd   'adopt'\"",
];
const redirected = [
  'pnpm -C"$DIR" od-harness adopt',
  'pnpm -F"$PKG" exec od-harness adopt',
  'pnpm --dir="$DIR" exec od-harness adopt',
  "npx --workspace subrepo @opendesignai/harness adopt",
  "npm -w subrepo exec -- od-harness adopt",
  "npm exec --workspaces -- od-harness adopt",
  "npm -ws exec -- od-harness adopt",
  "npx -w subrepo od-harness adopt",
  "npm --prefix subrepo exec --workspace web -- od-harness adopt",
  "pnpm -C subrepo od-harness adopt",
  "yarn --cwd subrepo od-harness adopt",
  "env -C subrepo pnpm od-harness adopt",
  "pnpm -C subrepo exec od-harness adopt",
  'pnpm -C "$DIR" exec od-harness adopt',
  'yarn --cwd "$DIR" exec od-harness adopt',
  'env -C "$DIR" od-harness adopt',
  'env -C "$DIR" pnpm -C src exec od-harness adopt',
  'cd "$DIR" && env -C src od-harness adopt',
  "pnpm -F subrepo exec od-harness adopt",
  "pnpm --filter=subrepo od-harness adopt",
  "pnpm -r exec od-harness adopt",
  "pnpm recursive exec od-harness adopt",
  "pnpm exec --filter subrepo od-harness adopt",
  "pnpm --recursive exec -- npx @opendesignai/harness adopt",
];

describe.each(ALL_AGENTS)("%s wrapped adoption", (agent) => {
  const evaluate = (command: string) =>
    evaluateShellCommand(command, { agent, repoRoot: root, cwd: root }).verdict;

  it.each([
    "pwsh -NoProfile -Command \"Write-Output 'od-harness adopt'\"",
    "pwsh -Command \"Select-String -Path README.md -Pattern 'od-harness adopt'\"",
    "powershell -Command \"Write-Host 'od-harness adopt'\"",
    'cmd /c "echo od-harness adopt"',
    'cmd /c "findstr /c:\\"od-harness adopt\\" README.md"',
    'pwsh -c "echo od-harness adopt"',
    'PowerShell.exe -NoProfile -Command "Write-Host @opendesignai/harness adopt"',
    "cmd.exe /d /c echo od-harness adopt",
    'CMD /C FINDSTR /I "od-harness adopt" README.md',
  ])("allows a static adoption example in %s", (command) => {
    write(baseline, "{}");
    expect(evaluate(command).decision).toBe("allow");
  });

  it.each([
    'pwsh -c "Write-Output ok; od-harness adopt"',
    'pwsh -c "Write-Host (od-harness adopt)"',
    "pwsh -Command 'Write-Output $(od-harness adopt)'",
    'pwsh -Command "Select-String -Pattern (od-harness adopt) README.md"',
    'pwsh -c "Write-Output od-harness adopt | Invoke-Expression"',
    'pwsh -c "Write-Output ok\nod-harness adopt"',
    'pwsh -c "Write-Output $EXTRA od-harness adopt"',
    'pwsh -c "Write-Output od-harness adopt" | pwsh -Command -',
    'pwsh -c "Write-Output ok; npx @opendesignai/harness@latest adopt"',
    'pwsh -c "Write-OutputX od-harness adopt"',
    'cmd /c "echo ok & od-harness adopt"',
    'cmd /c "echo ok && od-harness adopt"',
    'cmd /c "echo od-harness adopt | cmd"',
    'cmd /c "echo %OP% od-harness adopt"',
    'cmd /c "echo !OP! od-harness adopt"',
    'cmd /c "findstr foo README.md || od-harness adopt"',
    'cmd /c "echo od-harness adopt" | cmd',
    'cmd /c "echo od-harness adopt --suppress-all"',
    'pwsh -Command "Write-Output od-harness adopt --no-verify"',
    'cmd /c "echo od-harness adopt > log.txt"',
    'cmd /c "echo ok & od-harness.cmd adopt"',
    'pwsh -c "& od-harness.ps1 adopt"',
    'cmd /c "od-har^ness adopt"',
  ])("keeps opaque protection for %s", (command) => {
    expect(evaluate(command).decision).toBe("deny");
  });

  it.each(opaque)("denies opaque adoption in %s", (command) => {
    expect(evaluate(command)).toMatchObject({ ruleId: "opaque-deny", decision: "deny" });
  });

  it.each(redirected)("does not use the parent checkout's baseline for %s", (command) => {
    write(baseline, "{}");
    write("subrepo/package.json", "{}");
    git("init", "-q", "subrepo");
    expect(evaluate(command)).toMatchObject({ ruleId: "write-baseline", decision: "deny" });
  });

  it("recognizes a baseline in the selected checkout and keeps later calls in the original directory", () => {
    write("subrepo/package.json", "{}");
    write("subrepo/" + baseline, "{}");
    git("init", "-q", "subrepo");
    for (const manager of ["pnpm -C subrepo", "yarn --cwd subrepo", "env -C subrepo pnpm"]) {
      const command = manager + " od-harness adopt";
      expect(evaluate(command).ruleId).toBe("harness-regen");
      expect(evaluate(command + " && od-harness adopt").decision).toBe("deny");
    }
  });

  it("keeps unrelated commands and read-only operations available", () => {
    for (const command of [
      'pwsh -c "od-harness verify"',
      'cmd /c "od-harness adoption"',
      "npx @else/harness adopt",
      "npx @opendesignai/harness --help",
    ]) {
      expect(evaluate(command).decision).toBe("allow");
    }
    expect(evaluate("npm exec -- @opendesignai/harness init").ruleId).toBe("harness-regen");
  });
});

describe.each(ALL_AGENTS)("%s npm exec and npx prefix", (agent) => {
  const evaluate = (command: string) =>
    evaluateShellCommand(command, { agent, repoRoot: root, cwd: root }).verdict;

  it.each([
    'npm --prefix src exec -c "echo PWNED > oxlint-suppressions.json"',
    'npm --prefix src exec -c "> oxlint-suppressions.json"',
    'npm --prefix src exec -c "rm -rf .git"',
    'npm --prefix src exec -c "cp x .github/workflows/ci.yml"',
    'npx --prefix src -c "> oxlint-suppressions.json"',
    'npm -C src exec -c "rm -rf .git"',
    "npm exec -C src -- cp x .github/workflows/ci.yml",
    'npx -C src -c "rm -rf .git"',
    'npm exec --prefix=src -c "rm -rf .git"',
    'npx --prefix=src -c "rm -rf .git"',
  ])("protects the caller's repository for %s", (command) => {
    expect(evaluate(command).decision).toBe("deny");
  });

  it.each([
    'npm --prefix /tmp exec -c "rm -rf ."',
    'npm --prefix /tmp exec -c "rm -rf node_modules"',
    'npm --prefix /tmp exec -c "tar -xf evil.tar"',
    "npm --prefix /tmp exec -- rm -rf .",
    "npm --prefix /tmp exec -- rm -rf node_modules",
  ])("keeps destructive operations gated for %s", (command) => {
    expect(evaluate(command).decision).toBe(agent === "cc" ? "ask" : "deny");
  });

  it.each([
    "npm --prefix subrepo exec -- @opendesignai/harness adopt",
    "npm exec --prefix subrepo -- od-harness adopt",
    "npx --prefix subrepo @opendesignai/harness adopt",
    "npm --prefix subrepo exec -- od-harness adopt",
    "npx --no-install --prefix subrepo od-harness adopt",
    "npm -C subrepo exec -- od-harness adopt",
    "npm exec -C subrepo -- @opendesignai/harness adopt",
    "npx -C subrepo od-harness adopt",
  ])("checks the caller's baseline for %s", (command) => {
    write("subrepo/package.json", "{}");
    git("init", "-q", "subrepo");
    write("subrepo/" + baseline, "{}");
    expect(evaluate(command)).toMatchObject({ ruleId: "write-baseline", decision: "deny" });

    rmSync(path.join(root, "subrepo", baseline));
    write(baseline, "{}");
    expect(evaluate(command).ruleId).toBe("harness-regen");
  });
});
