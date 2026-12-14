import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { bash, cliEntry, invocation, invoke, root, write } from "./runtime-fixture.ts";

it.each(["cc", "codex", "agy"] as const)(
  "delivers a worktree-bound hint exactly once through %s",
  (agent) => {
    write(
      "report.json",
      JSON.stringify({
        startTime: 1,
        success: true,
        testResults: [
          { name: "test/slow.test.ts", startTime: 10, endTime: 18010, status: "passed" },
        ],
      }),
    );
    const payload = bash(agent, "od-harness perf report report.json");
    invoke(agent, "pre-bash", payload);
    const { options } = invocation(agent, "post-tool");
    const run = spawnSync(
      process.execPath,
      [fileURLToPath(cliEntry), "perf", "report", "report.json"],
      {
        cwd: root,
        encoding: "utf8",
        env: { ...options.env, CI: "", GITHUB_ACTIONS: "false" },
      },
    );
    const marker = run.stdout.match(/\[od-perf:[0-9a-f]+\]/)?.[0];
    expect(marker, run.stderr).toBeTruthy();
    const text = "Original output [od-perf:00000000000000000000000000000000] " + marker;
    const input = {
      ...payload,
      ...(agent === "agy" ? { result: text } : { tool_response: { stdout: text } }),
    };
    const result = invoke(agent, "post-tool", input);
    const out =
      agent === "agy"
        ? result.output["overwriteResult"]
        : (result.output["hookSpecificOutput"] as { additionalContext: string }).additionalContext;
    expect(out).toContain("test/slow.test.ts 18.00s");
    expect(out).toContain("describe.concurrent");
    if (agent === "agy") expect(out).toContain(text);
    expect(JSON.stringify(invoke(agent, "post-tool", input).output)).not.toContain("18.00s");
  },
);
