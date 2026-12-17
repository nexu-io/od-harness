import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateShellCommand } from "../../src/hook/rules/evaluate.ts";
import { ALL_AGENTS } from "../../src/hook/types.ts";
import { bash, decision, hooks, invoke, root, write } from "./runtime-fixture.ts";

const baseline = "oxlint-suppressions.json";
const commands = [
  "od-harness adopt",
  "pnpm exec od-harness adopt --preset base",
  "npm exec -- od-harness adopt",
  "npx od-harness adopt",
  "yarn od-harness adopt",
  "pnpm od-harness adopt",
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
