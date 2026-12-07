import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { childEnv } from "../../src/cli/child-env.ts";
import { hookCommand } from "../../src/hook/runtime/launcher.ts";
import type { AgentKind, HookEventKind } from "../../src/hook/types.ts";

// Launcher failure contract per agent (docs/hooks.md, "Fail-closed and fail-open error contract"):
// - Claude Code blocks on exit 2 and on `onFailure: "block"` (failed start, timeout, other codes).
// - Codex blocks on exit 2.
// - Antigravity 1.5.25 lets every execution error through, so the launcher must print
//   `{"decision":"deny"}` and exit 0 for a pre-tool event.

const EVENTS: readonly HookEventKind[] = [
  "pre-bash",
  "pre-edit",
  "post-tool",
  "stop",
  "session-start",
  "pre-invocation",
];
const PAYLOAD = JSON.stringify({
  cwd: "/",
  toolCall: { id: "call-1", name: "run_command", args: { CommandLine: "true" } },
});

let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "od-harness-launcher-"));
  mkdirSync(path.join(root, ".agents"));
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "fixture" }));
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function installHook(source: string, exports: Record<string, string> = { "./hook": "./hook.mjs" }) {
  const dir = path.join(root, "node_modules/@opendesignai/harness");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "@opendesignai/harness", version: "1.0.0", exports }),
  );
  writeFileSync(path.join(dir, "hook.mjs"), source);
}

function run(agent: AgentKind, event: HookEventKind, env: Record<string, string> = {}) {
  const config = hookCommand(agent, event);
  const options = {
    cwd: agent === "agy" ? path.join(root, ".agents") : root,
    input: PAYLOAD,
    encoding: "utf8" as const,
    timeout: 15_000,
    env: childEnv({ CLAUDE_PROJECT_DIR: root, ...env }),
  };
  const result =
    "args" in config
      ? spawnSync(config.command, [...config.args], options)
      : spawnSync(process.platform === "win32" ? "cmd.exe" : "/bin/sh", shellArgs(config.command), {
          ...options,
          windowsVerbatimArguments: process.platform === "win32",
        });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function shellArgs(command: string): string[] {
  return process.platform === "win32" ? ["/d", "/s", "/c", command] : ["-c", command];
}

function agyDecision(stdout: string): { decision: string; reason?: string } {
  const lines = stdout.trim().split("\n");
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0] ?? "") as { decision: string; reason?: string };
}

describe("hook launcher failure contract", () => {
  it("keeps the Claude Code and Codex commands byte-identical (Codex trust hash, ADR 0003)", () => {
    const hash = createHash("sha256");
    for (const agent of ["cc", "codex"] as const) {
      for (const event of EVENTS) hash.update(JSON.stringify(hookCommand(agent, event)));
    }
    expect(hash.digest("hex")).toBe(
      "8ca5b1df1c3fedff13bef84f0b29a9e4ca93e02ee71dfbeced549f28551a2af9",
    );
    for (const event of ["pre-bash", "pre-edit"] as const) {
      expect(hookCommand("cc", event)).toMatchObject({ onFailure: "block" });
    }
  });

  it.each(["pre-bash", "pre-edit"] as const)(
    "denies on Antigravity %s for a broken install, a missing export and a load error",
    (event) => {
      installHook("export {};\n", {});
      const missingExport = run("agy", event);
      expect(missingExport.status).toBe(0);
      expect(agyDecision(missingExport.stdout)).toMatchObject({ decision: "deny" });

      installHook('throw new Error("corrupt install");\n');
      const broken = run("agy", event);
      expect(broken.status).toBe(0);
      expect(broken.stderr).toContain("od-harness hook could not load");
      expect(agyDecision(broken.stdout)).toEqual({
        decision: "deny",
        reason: expect.stringContaining("od-harness hook could not load (Error)"),
      });
    },
  );

  it("keeps blocking with exit 2 on Claude Code and Codex for a load error", () => {
    installHook('throw new Error("corrupt install");\n');
    for (const agent of ["cc", "codex"] as const) {
      const result = run(agent, "pre-bash");
      expect(result.status, agent).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("od-harness hook could not load");
    }
  });

  it("still lets a fresh clone through with a notice on every agent", () => {
    for (const agent of ["cc", "codex", "agy"] as const) {
      const result = run(agent, "pre-bash");
      expect(result.status, agent).toBe(0);
      expect(result.stdout).toContain("od-harness is not installed");
    }
  });

  it.each([
    ["returns without output", "export async function runHook() {}\n"],
    ["exits 0 without output", "export async function runHook() { process.exit(0); }\n"],
    ["exits 3 without output", "export async function runHook() { process.exit(3); }\n"],
    [
      "throws after loading",
      'export async function runHook() { throw new Error("runtime failure"); }\n',
    ],
  ])("denies once on Antigravity when the hook %s", (_name, source) => {
    installHook(source);
    const result = run("agy", "pre-bash");
    expect(result.status).toBe(0);
    expect(agyDecision(result.stdout).decision).toBe("deny");
  });

  it("does not add a second decision after the hook answered on Antigravity", () => {
    installHook(
      'export async function runHook() { process.stdout.write(JSON.stringify({ decision: "allow" }) + "\\n"); process.exit(0); }\n',
    );
    expect(agyDecision(run("agy", "pre-bash").stdout)).toEqual({ decision: "allow" });
  });

  it("leaves Antigravity events other than pre-tool fail-open", () => {
    installHook('throw new Error("corrupt install");\n');
    for (const event of ["post-tool", "stop", "session-start", "pre-invocation"] as const) {
      const result = run("agy", event);
      expect(result.status, event).toBe(0);
      expect(result.stdout, event).toBe("");
    }
  });

  it("denies a stalled Antigravity hook before the agent's 10 second timeout", () => {
    installHook(
      "export async function runHook() { setInterval(() => {}, 1000); await new Promise(() => {}); }\n",
    );
    const started = Date.now();
    const result = run("agy", "pre-edit");
    const elapsed = Date.now() - started;
    expect(result.status).toBe(0);
    expect(agyDecision(result.stdout)).toEqual({
      decision: "deny",
      reason: expect.stringContaining("did not decide within 9 seconds"),
    });
    expect(hookCommand("agy", "pre-edit").timeout).toBe(10);
    expect(elapsed).toBeLessThan(10_000);
  }, 20_000);

  it.skipIf(process.platform === "win32")("denies on Antigravity when Node.js cannot start", () => {
    const empty = path.join(root, "empty-bin");
    mkdirSync(empty);
    for (const event of ["pre-bash", "pre-edit"] as const) {
      const result = run("agy", event, { PATH: empty });
      expect(result.status, event).toBe(0);
      expect(agyDecision(result.stdout)).toEqual({
        decision: "deny",
        reason: expect.stringContaining("could not start Node.js"),
      });
    }
    // Codex and Claude Code report the failed start to the agent instead (exit 127, ENOENT).
    expect(run("codex", "pre-bash", { PATH: empty }).status).toBe(127);
  });
});
