import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { readHarnessHooks } from "../../src/cli/config.ts";
import { normalizeHookPayload } from "../../src/hook/adapters/normalize.ts";
import { HookIO } from "../../src/hook/runtime/io.ts";
import { stop as runStop } from "../../src/hook/runtime/session.ts";
import { hasUnverifiedStop } from "../../src/hook/runtime/state.ts";
import {
  root,
  tmp,
  git,
  write,
  hooks,
  invoke,
  decision,
  edit,
  stop,
  dirtyForStop,
} from "./runtime-fixture.ts";

describe("post-tool feedback and Stop gate", () => {
  it("keeps an idle Stop blocked until the selected base shares history", () => {
    dirtyForStop("require('node:fs').writeFileSync('node_modules/checked', '')", "agy");
    git("update-ref", "-d", "refs/remotes/origin/main");
    const first = invoke("agy", "stop", stop("agy"));
    expect(first.output).toMatchObject({
      decision: "continue",
      reason: expect.stringContaining("git fetch origin main"),
    });

    const unrelated = execFileSync("git", ["commit-tree", "HEAD^{tree}", "-m", "other root"], {
      cwd: root,
      encoding: "utf8",
    }).trim();
    git("update-ref", "refs/remotes/origin/main", unrelated);
    expect(invoke("agy", "stop", stop("agy", true)).output).toMatchObject({
      decision: "continue",
      reason: expect.stringContaining("git fetch --unshallow"),
    });

    git("update-ref", "refs/remotes/origin/main", "HEAD");
    expect(decision(invoke("agy", "stop", stop("agy", true)))).toBe("allow");
    expect(existsSync(path.join(root, "node_modules/checked"))).toBe(true);
  });

  it("shares the Stop block limit between environment errors and findings", () => {
    dirtyForStop(
      "process.exit(require('node:fs').existsSync('node_modules/ready') ? 1 : 2)",
      "agy",
    );
    for (const active of [false, true]) {
      expect(invoke("agy", "stop", stop("agy", active)).output).toMatchObject({
        decision: "continue",
        reason: expect.stringContaining("exit 2"),
      });
    }
    const unverified = invoke("agy", "stop", stop("agy", true));
    expect(decision(unverified)).toBe("allow");
    expect(unverified.stderr).toContain("NOT VERIFIED:");
    expect(unverified.stderr).toContain("exit 2");

    // Repair the check environment without changing the worktree fingerprint.
    write("node_modules/ready", "");
    for (let attempt = 0; attempt < 2; attempt++) {
      const findings = invoke("agy", "stop", stop("agy", true));
      expect(decision(findings)).toBe("allow");
      expect(findings.stderr).toContain("check failed");
      expect(findings.stderr).not.toContain("NOT VERIFIED:");
    }
  });

  it.each(["cc", "codex", "agy"] as const)(
    "reruns active %s Stop after edits, caps findings blocks, and allows a repair",
    (agent) => {
      dirtyForStop(
        [
          "const fs = require('node:fs');",
          "fs.appendFileSync('node_modules/checks', 'checked\\n');",
          "process.exit(fs.readFileSync('src/example.ts', 'utf8').includes('version = 5;') ? 0 : 1);",
        ].join("\n"),
        agent,
      );
      const block = agent === "agy" ? "continue" : "block";
      const files = path.join(root, "node_modules/checks");
      expect(decision(invoke(agent, "stop", stop(agent)))).toBe(block);

      write("src/example.ts", "export const version = 3;\n");
      invoke(agent, "post-tool", edit(agent));
      expect(decision(invoke(agent, "stop", stop(agent, true)))).toBe(block);

      write("src/example.ts", "export const version = 4;\n");
      invoke(agent, "post-tool", edit(agent));
      const allowed = invoke(agent, "stop", stop(agent, true));
      expect(decision(allowed)).toBe("allow");
      const notice = agent === "agy" ? allowed.stderr : allowed.output["systemMessage"];
      expect(notice).toContain("The od-harness Stop check failed");
      expect(readFileSync(files, "utf8")).toBe("checked\n".repeat(3));

      write("src/example.ts", "export const version = 5;\n");
      invoke(agent, "post-tool", edit(agent));
      expect(invoke(agent, "stop", stop(agent, true))).toEqual({
        status: 0,
        stderr: "",
        output: {},
      });
      expect(readFileSync(files, "utf8")).toBe("checked\n".repeat(4));
    },
  );

  it("marks a timed-out Stop unverified after spending its two-block budget", async () => {
    dirtyForStop("process.exit(0)");
    const worktree = realpathSync.native(root);
    const repo = { root: worktree, projectRoot: worktree, config: readHarnessHooks(root) };
    const run = (active: boolean) =>
      runStop(
        // Stop reserves one second for persisting the outcome after the check deadline.
        new HookIO(1_000),
        normalizeHookPayload("cc", "stop", stop("cc", active)),
        repo,
        [repo],
        process.platform === "darwin" || process.platform === "win32" ? process.platform : "linux",
      );
    vi.stubEnv("TMPDIR", tmp);
    vi.stubEnv("TEMP", tmp);
    vi.stubEnv("TMP", tmp);
    try {
      for (const active of [false, true]) {
        await expect(run(active)).resolves.toMatchObject({
          decision: "block",
          reason: expect.stringContaining("hook exceeded its internal deadline"),
        });
        expect(hasUnverifiedStop(root)).toBe(false);
      }
      await expect(run(true)).resolves.toMatchObject({
        decision: "allow-with-notice",
        notice: expect.stringMatching(/^NOT VERIFIED:[\s\S]*hook exceeded its internal deadline/),
      });
      expect(hasUnverifiedStop(root)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("checks a committed change and caches a failing fingerprint before enforcing the retry cap", () => {
    hooks({
      stopCommand: [process.execPath, "-e", "console.error('fix the gate'); process.exit(1)"],
    });
    write("src/example.ts", "export const version = 2;\n");
    invoke("codex", "post-tool", edit("codex"));
    git("add", ".");
    git("commit", "-qm", "change");
    expect(invoke("codex", "stop", stop("codex")).output["reason"]).toContain("fix the gate");
    expect(invoke("codex", "stop", stop("codex")).output["systemMessage"]).toContain(
      "fix the gate",
    );
    write("src/example.ts", "export const version = 3;\n");
    invoke("codex", "post-tool", edit("codex"));
    expect(decision(invoke("codex", "stop", stop("codex")))).toBe("block");
    write("src/example.ts", "export const version = 4;\n");
    invoke("codex", "post-tool", edit("codex"));
    expect(decision(invoke("codex", "stop", stop("codex")))).toBe("allow");
    expect(readFileSync(path.join(root, "src/example.ts"), "utf8")).toContain("version = 4");
  });
});
