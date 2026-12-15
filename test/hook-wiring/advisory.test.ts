import { describe, expect, it, vi } from "vitest";
import { hasUnverifiedStop } from "../../src/hook/runtime/state.ts";
import { ALL_AGENTS } from "../../src/hook/types.ts";
import { bash, edit, hooks, invoke, root, stop, tmp, write } from "./runtime-fixture.ts";

describe.each(ALL_AGENTS)("%s advisory hooks", (agent) => {
  it("allows a workflow violation with a notice and still rejects protected writes", () => {
    hooks({ mode: "advisory" });
    const command = "git commit --no-verify -m wip";
    const notice =
      "Advisory (git-bypass-hooks). Default policy: Bypassing git hooks in 'git commit' with '--no-verify' / '-n' is denied.";
    expect(invoke(agent, "pre-bash", bash(agent, command))).toEqual({
      status: 0,
      stderr: "",
      output:
        agent === "agy"
          ? { decision: "allow", reason: notice }
          : {
              systemMessage: notice,
              hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: notice },
            },
    });
    const protectedWrite = "echo 1 > oxlint-suppressions.json";
    const denial = invoke(agent, "pre-bash", bash(agent, protectedWrite));
    expect(denial.output).toMatchObject(
      agent === "agy"
        ? { decision: "deny" }
        : { hookSpecificOutput: { permissionDecision: "deny" } },
    );
    expect(invoke(agent, "pre-bash", bash(agent, command + " && " + protectedWrite))).toEqual(
      denial,
    );
  });

  it("reports a failed check on the first Stop and on a cache hit", () => {
    hooks({
      mode: "advisory",
      stopCommand: [process.execPath, "-e", "console.log('lint failed'); process.exit(1)"],
    });
    write("src/example.ts", "export const version = 2;\n");
    expect(invoke(agent, "post-tool", edit(agent)).status).toBe(0);
    const notice = "The od-harness Stop check failed.\nlint failed";
    for (const active of [false, true]) {
      expect(invoke(agent, "stop", stop(agent, active))).toEqual({
        status: 0,
        stderr: agent === "agy" ? notice + "\n" : "",
        output: agent === "agy" ? {} : { systemMessage: notice },
      });
    }
  });
});

it.each([0, 1, 2])("includes missing evidence with Stop command exit %i", (exit) => {
  write(
    ".harness/config.json",
    JSON.stringify({
      hooks: {
        mode: "advisory",
        stopCommand: [process.execPath, "-e", `console.log('check'); process.exit(${exit})`],
      },
      verify: {
        evidence: [{ id: "ui", kind: "screenshot", paths: ["src/**"], run: "echo capture" }],
      },
    }),
  );
  write("src/example.ts", "export const version = 2;\n");
  invoke("cc", "post-tool", edit("cc"));
  const checks = [
    "",
    "The od-harness Stop check failed.\ncheck\n",
    "NOT VERIFIED: The od-harness Stop check could not run (exit 2).\ncheck\n",
  ];
  const missing =
    "NOT VERIFIED: Missing, stale or invalid runtime evidence: screenshot (ui).\nRun od-harness verify --quick --evidence from the worktree root and attach the resulting files.";
  try {
    for (const key of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(key, tmp);
    for (const active of [false, true]) {
      expect(invoke("cc", "stop", stop("cc", active))).toEqual({
        status: 0,
        stderr: "",
        output: { systemMessage: checks[exit] + missing },
      });
      expect(hasUnverifiedStop(root)).toBe(true);
    }
  } finally {
    vi.unstubAllEnvs();
  }
});
