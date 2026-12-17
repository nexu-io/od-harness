import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { hasUnverifiedStop } from "../../src/hook/runtime/state.ts";
import { ALL_AGENTS } from "../../src/hook/types.ts";
import {
  bash,
  cliEntry,
  decision,
  dirtyForStop,
  edit,
  git,
  hooks,
  invoke,
  root,
  stop,
  tmp,
  write,
} from "./runtime-fixture.ts";

const baseline = "oxlint-suppressions.json";
const debt = '{"src/example.ts":{"no-console":{"count":2}}}';
const mutate = "require('node:fs').appendFileSync('src/example.ts', '// moved\\n')";

describe.each(ALL_AGENTS)("%s Stop", (agent) => {
  it("rechecks a moving tree, reports the exhausted budget and clears the warning on success", () => {
    dirtyForStop(`if (!require('node:fs').existsSync('node_modules/ready')) ${mutate}`, agent);
    for (const active of [false, true]) {
      const result = invoke(agent, "stop", stop(agent, active));
      expect(decision(result)).toBe(agent === "agy" ? "continue" : "block");
      expect(result.output["reason"]).toContain("worktree changed");
    }
    const last = invoke(agent, "stop", stop(agent, true));
    expect(decision(last)).toBe("allow");
    expect(agent === "agy" ? last.stderr : last.output["systemMessage"]).toMatch(
      /NOT VERIFIED: .*worktree changed/,
    );
    expect(readFileSync(path.join(root, "src/example.ts"), "utf8")).toContain(
      "// moved\n".repeat(3),
    );
    vi.stubEnv("TMPDIR", tmp);
    vi.stubEnv("TEMP", tmp);
    vi.stubEnv("TMP", tmp);
    try {
      expect(hasUnverifiedStop(root)).toBe(true);
      write("node_modules/ready", "");
      expect(invoke(agent, "stop", stop(agent, true))).toEqual({
        status: 0,
        stderr: "",
        output: {},
      });
      expect(hasUnverifiedStop(root)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reports a moving tree immediately in advisory mode", () => {
    hooks({ mode: "advisory", stopCommand: [process.execPath, "-e", mutate] });
    invoke(agent, "post-tool", edit(agent));
    const result = invoke(agent, "stop", stop(agent));
    expect(decision(result)).toBe("allow");
    expect(agent === "agy" ? result.stderr : result.output["systemMessage"]).toContain(
      "NOT VERIFIED:",
    );
  });

  it.each(["enforce", "advisory"])(
    "accepts the recommended standalone refresh in %s mode",
    (mode) => {
      hooks({ mode });
      write("src/example.ts", "console.log(1);\n");
      write(baseline, debt);
      git("add", ".");
      git("commit", "-qm", "stale suppression");
      const payload = bash(agent, "od-harness baseline refresh");
      expect(decision(invoke(agent, "pre-bash", payload))).toBe("allow");
      const result = execFileSync(
        process.execPath,
        [fileURLToPath(cliEntry), "baseline", "refresh"],
        { cwd: root, encoding: "utf8" },
      );
      expect(result).toContain("+0 -1 suppressions");
      const after = invoke(agent, "post-tool", { ...payload, result });
      expect(JSON.stringify(after)).not.toContain("changed protected files");
      expect(invoke(agent, "stop", stop(agent))).toEqual({ status: 0, stderr: "", output: {} });
    },
  );
});

it.each([
  ["od-harness baseline refresh && echo done", "{}"],
  ["od-harness baseline refresh > extra", "{}"],
  ["od-harness baseline refresh", '{"other.ts":{"no-console":{"count":1}}}'],
  ["od-harness baseline refresh", '{"src/example.ts":{"no-console":{"count":3}}}'],
  ["od-harness baseline refresh", "invalid"],
])("keeps unexpected changes protected after %s (%s)", (command, contents) => {
  write(baseline, debt);
  const payload = bash("codex", command);
  invoke("codex", "pre-bash", payload);
  write(baseline, contents);
  expect(invoke("codex", "post-tool", payload).output["systemMessage"]).toContain(baseline);
  expect(decision(invoke("codex", "stop", stop("codex")))).toBe("block");
});

it("only exempts the suppression file for a wrapped refresh", () => {
  write(baseline, debt);
  const payload = bash("cc", "pnpm exec od-harness baseline refresh");
  invoke("cc", "pre-bash", payload);
  write(baseline, "{}");
  write(".codex/hooks.json", "{}");
  const notice = invoke("cc", "post-tool", payload).output["systemMessage"];
  expect(notice).toContain(".codex/hooks.json");
  expect(notice).not.toContain(baseline);
  expect(decision(invoke("cc", "stop", stop("cc")))).toBe("block");
});

it("checks evidence for paths introduced by a successful command on the retry", () => {
  const script = "require('node:fs').writeFileSync('generated.ts', 'export const x = 1;')";
  write(
    ".harness/config.json",
    JSON.stringify({
      hooks: { stopCommand: [process.execPath, "-e", script] },
      verify: {
        evidence: [{ id: "ui", kind: "screenshot", paths: ["generated.ts"], run: "echo capture" }],
      },
    }),
  );
  invoke("cc", "post-tool", edit("cc"));
  expect(invoke("cc", "stop", stop("cc")).output["reason"]).toContain("worktree changed");
  expect(invoke("cc", "stop", stop("cc", true)).output["reason"]).toContain("screenshot (ui)");
  expect(invoke("cc", "stop", stop("cc", true)).output["systemMessage"]).toContain("NOT VERIFIED:");
});
