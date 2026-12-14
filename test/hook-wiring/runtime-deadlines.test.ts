import { describe, expect, it } from "vitest";
import { hookDeadlineMs } from "../../src/hook/define.ts";
import { hookCommand } from "../../src/hook/runtime/launcher.ts";
import { dirtyForStop, invoke, stop, decision } from "./runtime-fixture.ts";

describe("wiring review regressions", () => {
  it.each(["cc", "codex", "agy"] as const)("E14 configures the hook timeouts for %s", (agent) => {
    const preTimeout = agent === "cc" ? 5 : 10;
    const preDeadline = agent === "cc" ? 4_000 : 8_000;
    expect(hookCommand(agent, "pre-bash").timeout).toBe(preTimeout);
    expect(hookCommand(agent, "pre-edit").timeout).toBe(preTimeout);
    expect(hookDeadlineMs(agent, "pre-bash")).toBe(preDeadline);
    expect(hookDeadlineMs(agent, "pre-edit")).toBe(preDeadline);
    expect(hookCommand(agent, "stop").timeout).toBe(180);
    expect(hookDeadlineMs(agent, "stop")).toBe(170_000);
  });

  it.each(["cc", "agy"] as const)(
    "E14 blocks Stop for %s after a 4.5 second check fails",
    (agent) => {
      dirtyForStop(
        "setTimeout(() => { console.error('slow finding'); process.exitCode = 1 }, 4500)",
        agent,
      );
      const result = invoke(agent, "stop", stop(agent));
      expect(decision(result)).toBe(agent === "agy" ? "continue" : "block");
      expect(result.output["reason"]).toContain("slow finding");
    },
    10_000,
  );
});
