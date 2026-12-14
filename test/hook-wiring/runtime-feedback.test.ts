import { spawnSync } from "node:child_process";
import { existsSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  sandbox,
  root,
  pkg,
  git,
  write,
  hooks,
  invocation,
  invoke,
  decision,
  bash,
  edit,
  stop,
  dirtyForStop,
} from "./runtime-fixture.ts";

describe("post-tool feedback and Stop gate", () => {
  it.each(["cc", "codex", "agy"] as const)(
    "flags a new lint location and retains the tool result for %s when supported",
    (agent) => {
      write("src/example.ts", "console.log(1);\n");
      write("oxlint-suppressions.json", '{"src/example.ts":{"no-console":{"count":1}}}');
      git("add", ".");
      git("commit", "-qm", "baseline");
      write("src/example.ts", "console.log(1);\nconsole.log(2);\n");
      const result = invoke(agent, "post-tool", edit(agent));
      const feedback = JSON.stringify(result.output);
      expect(feedback).toContain("src/example.ts:2:1");
      expect(feedback).not.toContain("src/example.ts:1:1");
      if (agent === "agy") {
        expect(result.output["overwriteResult"]).toMatch(/^Edit completed successfully\./);
        expect(result.output["overwriteResult"]).toContain("Read src/AGENTS.md");
        expect(invoke(agent, "post-tool", edit(agent)).output["overwriteResult"]).not.toContain(
          "Read src/AGENTS.md",
        );
      } else {
        expect(result.output["hookSpecificOutput"]).toMatchObject({ hookEventName: "PostToolUse" });
      }
    },
  );

  it("uses PreInvocation once when an Antigravity tool result is absent", () => {
    const { result: _result, ...payload } = edit("agy");
    invoke("agy", "post-tool", payload);
    const first = invoke("agy", "pre-invocation", {
      cwd: root,
      conversationId: "fixture-session",
      invocationNum: 1,
    });
    expect(JSON.stringify(first.output)).toContain("Read src/AGENTS.md");
    expect(
      invoke("agy", "pre-invocation", {
        cwd: root,
        conversationId: "fixture-session",
        invocationNum: 2,
      }).output,
    ).toEqual({});
  });

  it.each(["cc", "codex", "agy"] as const)(
    "reports shell changes to protected files and blocks %s Stop once",
    (agent) => {
      write("oxlint-suppressions.json", "{}");
      const payload = bash(agent, "node script.mjs");
      expect(decision(invoke(agent, "pre-bash", payload))).toBe("allow");
      write("oxlint-suppressions.json", "{ }");
      const after = invoke(agent, "post-tool", { ...payload, result: "Original output" });
      expect(JSON.stringify(after.output)).toContain("changed protected files");
      expect(JSON.stringify(after.output)).toContain("git checkout");
      if (agent === "agy") expect(after.output["overwriteResult"]).toMatch(/^Original output/);
      expect(decision(invoke(agent, "stop", stop(agent)))).toBe(
        agent === "agy" ? "continue" : "block",
      );
      expect(decision(invoke(agent, "stop", stop(agent, true)))).toBe("allow");
      expect(decision(invoke(agent, "stop", stop(agent)))).toBe("allow");
    },
  );

  it("checks file contents and symlink targets inside a linked harness install", () => {
    const install = path.join(sandbox, "harness");
    const target = path.join(sandbox, "target.json");
    renameSync(pkg, install);
    symlinkSync(install, pkg, "junction");
    writeFileSync(path.join(install, "data.json"), '{"x":1}');
    writeFileSync(target, '{"x":1}');
    symlinkSync(target, path.join(install, "linked.json"), "file");

    const payload = bash("codex", "node script.mjs");
    expect(decision(invoke("codex", "pre-bash", payload))).toBe("allow");
    writeFileSync(path.join(install, "data.json"), '{"x":2}');
    writeFileSync(target, '{"x":2}');
    const after = invoke("codex", "post-tool", payload);
    expect(after.output["systemMessage"]).toContain(
      "- node_modules/@opendesignai/harness/data.json",
    );
    expect(after.output["systemMessage"]).toContain(
      "- node_modules/@opendesignai/harness/linked.json",
    );
    expect(decision(invoke("codex", "stop", stop("codex")))).toBe("block");
  });

  it.each([
    ["a tracked", true, ""],
    ["an untracked", false, ""],
    ["a tracked (literal pathspecs)", true, "GIT_LITERAL_PATHSPECS"],
    ["a tracked (icase pathspecs)", true, "GIT_ICASE_PATHSPECS"],
  ])("checks a harness install next to %s nested package.json", (_label, tracked, variable) => {
    if (variable) vi.stubEnv(variable, "1");
    const nested = "packages/app/node_modules/@opendesignai/harness/data.json";
    write("packages/app/package.json", "{}");
    write(nested, '{"x":1}');
    if (tracked) {
      git("add", "packages/app/package.json");
      git("commit", "-qm", "nested package");
    }
    try {
      const payload = bash("codex", "node script.mjs");
      expect(decision(invoke("codex", "pre-bash", payload))).toBe("allow");
      write(nested, '{"x":2}');
      const after = invoke("codex", "post-tool", payload);
      expect(after.output["systemMessage"]).toContain(`- ${nested}`);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("skips pure Q&A, unchanged shell calls and non-idle Antigravity", () => {
    hooks({ stopCommand: [process.execPath, "-e", "process.exit(1)"] });
    git("add", ".");
    git("commit", "-qm", "config");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    expect(decision(invoke("agy", "stop", stop("agy")))).toBe("allow");
    const payload = bash("agy", "echo ok");
    invoke("agy", "pre-bash", payload);
    invoke("agy", "post-tool", { ...payload, result: "ok" });
    expect(decision(invoke("agy", "stop", stop("agy")))).toBe("allow");
    write("src/example.ts", "export const version = 2;\n");
    invoke("agy", "post-tool", edit("agy"));
    expect(decision(invoke("agy", "stop", stop("agy", false, false)))).toBe("allow");
    expect(decision(invoke("agy", "stop", stop("agy")))).toBe("continue");
    expect(decision(invoke("agy", "stop", stop("agy", true)))).toBe("allow");
  });

  it.each([
    "od-harness size --init",
    "od-harness size --update",
    "od-harness baseline move old.ts new.ts",
  ])("keeps the legacy size file protected after %s", (command) => {
    const legacy = ".harness/size-baseline.json";
    write(legacy, '{"files":{"old.ts":900}}');
    const payload = bash("cc", command);
    expect(decision(invoke("cc", "pre-bash", payload))).toBe("allow");
    write(legacy, '{"files":{"old.ts":901}}');
    const after = invoke("cc", "post-tool", { ...payload, result: "Original output" });
    expect(after.output["systemMessage"]).toContain(`changed protected files:\n- ${legacy}`);
    expect(decision(invoke("cc", "stop", stop("cc")))).toBe("block");
  });

  it.each(["cc", "codex", "agy"] as const)(
    "allows %s Stop with a warning after two blocks for a missing base",
    (agent) => {
      dirtyForStop("require('node:fs').writeFileSync('node_modules/checked', '')", agent);
      git("update-ref", "-d", "refs/remotes/origin/main");
      for (const active of [false, true]) {
        expect(invoke(agent, "stop", stop(agent, active)).output).toMatchObject({
          decision: agent === "agy" ? "continue" : "block",
          reason: expect.stringContaining("git fetch origin main"),
        });
      }

      for (let attempt = 0; attempt < 2; attempt++) {
        const allowed = invoke(agent, "stop", stop(agent, true));
        expect(allowed.status).toBe(0);
        expect(decision(allowed)).toBe("allow");
        const notice = agent === "agy" ? allowed.stderr : allowed.output["systemMessage"];
        expect(notice).toContain("NOT VERIFIED:");
        expect(notice).toContain("git fetch origin main");
      }
      expect(existsSync(path.join(root, "node_modules/checked"))).toBe(false);

      git("update-ref", "refs/remotes/origin/main", "HEAD");
      expect(invoke(agent, "stop", stop(agent, true))).toEqual({
        status: 0,
        stderr: "",
        output: {},
      });
      expect(existsSync(path.join(root, "node_modules/checked"))).toBe(true);
    },
  );

  it("reports the unverified Stop state in a later standalone verify", () => {
    dirtyForStop("process.exit(0)");
    git("update-ref", "-d", "refs/remotes/origin/main");
    for (const active of [false, true, true]) invoke("cc", "stop", stop("cc", active));

    const cli = fileURLToPath(new URL("../../src/cli/index.ts", import.meta.url));
    const verify = (...args: string[]) =>
      spawnSync(process.execPath, [cli, "verify", "--quick", "--no-slot", "--json", ...args], {
        cwd: root,
        encoding: "utf8",
        env: invocation("cc", "stop").options.env,
      });
    const unavailable = verify();
    expect(unavailable.status).toBe(2);
    expect(unavailable.stderr).toContain("NOT VERIFIED:");
    expect(unavailable.stderr).toContain("git fetch origin main");

    const repaired = verify("--base", "HEAD");
    expect(repaired.status, repaired.stderr).toBe(0);
    expect(repaired.stderr).toContain("NOT VERIFIED:");
    expect(JSON.parse(repaired.stdout)).toMatchObject({ ok: true, exitCode: 0 });

    git("update-ref", "refs/remotes/origin/main", "HEAD");
    expect(invoke("cc", "stop", stop("cc", true)).output).toEqual({});
    expect(verify().stderr).toBe("");
  });
});
