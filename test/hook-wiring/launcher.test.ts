import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it, type TestContext } from "vitest";
import { childEnv } from "../../src/cli/child-env.ts";
import { hookCommand } from "../../src/hook/runtime/launcher.ts";
import type { AgentKind, HookEventKind } from "../../src/hook/types.ts";
import { runHookProcess } from "./run-hook.ts";

// Launcher failure contract per agent (docs/hooks.md, "Fail-closed and fail-open error contract"):
// - Claude Code and Codex (0.173+) block on exit 2 and on failed starts and timeouts with onFailure.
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

const HOST_ENV = childEnv({});
const envKeys = (name: string) => Object.keys(HOST_ENV).filter((key) => key.toUpperCase() === name);
// Resolved before a test empties PATH; Windows environment names are case-insensitive.
const SHELL_WINDOWS = path.join(
  HOST_ENV[envKeys("SYSTEMROOT")[0] ?? ""] ?? "C:\\Windows",
  "System32",
  "cmd.exe",
);

function hookEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env = childEnv({});
  if ("PATH" in extra) for (const key of envKeys("PATH")) delete env[key];
  return { ...env, ...extra };
}

function launcher({ onTestFinished }: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), "od-harness-launcher-"));
  // Windows can hold the worker cwd briefly after the supervisor terminates it.
  onTestFinished(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  mkdirSync(path.join(root, ".agents"));
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "fixture" }));

  function installHook(
    source: string,
    exports: Record<string, string> = { "./hook": "./hook.mjs" },
  ) {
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
      env: hookEnv({ CLAUDE_PROJECT_DIR: root, ...env }),
    };
    return "args" in config
      ? runHookProcess(config.command, [...config.args], options)
      : runHookProcess(
          process.platform === "win32" ? SHELL_WINDOWS : "/bin/sh",
          shellArgs(config.command),
          {
            ...options,
            windowsVerbatimArguments: process.platform === "win32",
          },
        );
  }
  return { root, installHook, run };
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
  it("changes only onFailure on Codex pre-tool commands since the original trust snapshot", () => {
    const hash = createHash("sha256");
    for (const agent of ["cc", "codex"] as const) {
      for (const event of EVENTS) {
        const hook = hookCommand(agent, event);
        const pre = event === "pre-bash" || event === "pre-edit";
        expect(hook.onFailure).toBe(pre ? "block" : undefined);
        const original = agent === "codex" && pre ? { ...hook, onFailure: undefined } : hook;
        hash.update(JSON.stringify(original));
      }
    }
    expect(hash.digest("hex")).toBe(
      "8ca5b1df1c3fedff13bef84f0b29a9e4ca93e02ee71dfbeced549f28551a2af9",
    );
    for (const event of EVENTS) expect(hookCommand("agy", event)).not.toHaveProperty("onFailure");
  });

  it.for(["pre-bash", "pre-edit"] as const)(
    "denies on Antigravity %s for a broken install, a missing export and a load error",
    async (event, context) => {
      const { installHook, run } = launcher(context);
      installHook("export {};\n", {});
      const missingExport = await run("agy", event);
      expect(missingExport.status).toBe(0);
      expect(agyDecision(missingExport.stdout)).toMatchObject({ decision: "deny" });

      installHook('throw new Error("corrupt install");\n');
      const broken = await run("agy", event);
      expect(broken.status).toBe(0);
      expect(broken.stderr).toContain("od-harness hook could not load");
      expect(agyDecision(broken.stdout)).toEqual({
        decision: "deny",
        reason: expect.stringContaining("od-harness hook could not load."),
      });
    },
  );

  it("keeps blocking with exit 2 on Claude Code and Codex for a load error", async (context) => {
    const { installHook, run } = launcher(context);
    installHook('throw new Error("corrupt install");\n');
    for (const agent of ["cc", "codex"] as const) {
      const result = await run(agent, "pre-bash");
      expect(result.status, agent).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("od-harness hook could not load");
    }
  });

  it("still lets a fresh clone through with a notice on every agent", async (context) => {
    const { run } = launcher(context);
    for (const agent of ["cc", "codex", "agy"] as const) {
      const result = await run(agent, "pre-bash");
      expect(result.status, agent).toBe(0);
      expect(result.stdout).toContain("od-harness is not installed");
    }
  });

  it.for<[string, string]>([
    ["returns without output", "export async function runHook() {}\n"],
    ["exits 0 without output", "export async function runHook() { process.exit(0); }\n"],
    ["exits 3 without output", "export async function runHook() { process.exit(3); }\n"],
    [
      "throws after loading",
      'export async function runHook() { throw new Error("runtime failure"); }\n',
    ],
    [
      "prints two decisions at once",
      'export async function runHook() { process.stdout.write(\'{"decision":"allow"}\\n{"decision":"deny"}\\n\'); }\n',
    ],
    [
      "prints a diagnostic before its decision",
      'export async function runHook() { process.stdout.write("loading\\n"); process.stdout.write(\'{"decision":"allow"}\\n\'); }\n',
    ],
    [
      "prints half a decision and exits",
      "export async function runHook() { process.stdout.write('{\"decision\":', () => process.exit(3)); }\n",
    ],
    [
      "prints two decisions in separate writes",
      'export async function runHook() { process.stdout.write(\'{"decision":"allow"}\\n\'); await new Promise((r) => setTimeout(r, 300)); process.stdout.write(\'{"decision":"deny"}\\n\'); }\n',
    ],
    [
      "pads a decision past 1 MiB",
      'export async function runHook() { process.stdout.write(\'{"decision":"allow"}\' + " ".repeat(1024 * 1024) + "\\n"); }\n',
    ],
    [
      "decides and then exits 3",
      'export async function runHook() { process.stdout.write(\'{"decision":"allow"}\\n\', () => process.exit(3)); }\n',
    ],
    [
      "decides and then throws",
      "export async function runHook() { process.stdout.write('{\"decision\":\"allow\"}\\n', () => setTimeout(() => { throw new Error('late failure'); })); }\n",
    ],
    [
      "decides and then is killed by a signal",
      "export async function runHook() { process.stdout.write('{\"decision\":\"allow\"}\\n', () => process.kill(process.pid, 'SIGKILL')); await new Promise(() => {}); }\n",
    ],
    [
      "prints a decision that is neither allow nor deny",
      'export async function runHook() { process.stdout.write(\'{"decision":"ask"}\\n\'); }\n',
    ],
  ])("denies once on Antigravity when the hook %s", async ([_name, source], context) => {
    const { installHook, run } = launcher(context);
    installHook(source);
    for (const event of ["pre-bash", "pre-edit"] as const) {
      const result = await run("agy", event);
      expect(result.status, event).toBe(0);
      expect(agyDecision(result.stdout).decision, event).toBe("deny");
    }
  });

  it.for<[string, string]>([
    [
      "answers and exits",
      'export async function runHook() { process.stdout.write(JSON.stringify({ decision: "allow" }) + "\\n"); process.exit(0); }\n',
    ],
    [
      "writes its decision in two parts",
      'export async function runHook() { process.stdout.write(\'{"decision":\'); process.stdout.write(\'"allow","reason":"split"}\\n\'); }\n',
    ],
    [
      "writes its decision to fd 1 directly",
      'import { writeSync } from "node:fs"; export async function runHook() { writeSync(1, \'{"decision":"allow","reason":"split"}\\n\'); }\n',
    ],
    // Windows has no process group to kill, so a process left holding stdout ends in the deadline.
    ...(process.platform === "win32"
      ? []
      : [
          [
            "leaves a process behind that holds stdout and stderr",
            'import { spawn } from "node:child_process"; export async function runHook() { spawn(process.execPath, ["-e", "setTimeout(() => {}, 12500)"], { stdio: "inherit" }).unref(); process.stdout.write(\'{"decision":"allow"}\\n\'); }\n',
          ] satisfies [string, string],
        ]),
    [
      "leaves a detached process behind that holds stderr",
      // Outside the fixture, so Windows can delete it while the process still runs.
      'import { spawn } from "node:child_process"; import { tmpdir } from "node:os"; export async function runHook() { spawn(process.execPath, ["-e", "setTimeout(() => {}, 12500)"], { stdio: ["ignore", "ignore", "inherit"], detached: true, cwd: tmpdir() }).unref(); process.stdout.write(\'{"decision":"allow"}\\n\'); }\n',
    ],
  ])(
    "forwards exactly one decision on Antigravity when the hook %s",
    async ([_name, source], context) => {
      const { installHook, run } = launcher(context);
      installHook(source);
      const started = Date.now();
      const output = agyDecision((await run("agy", "pre-bash")).stdout);
      expect(output.decision).toBe("allow");
      expect(Date.now() - started).toBeLessThan(5_000);
    },
  );

  it("leaves Antigravity events other than pre-tool unchanged", async (context) => {
    const { installHook, run } = launcher(context);
    installHook('throw new Error("corrupt install");\n');
    for (const event of ["post-tool", "stop", "session-start", "pre-invocation"] as const) {
      const result = await run("agy", event);
      expect(result.status, event).toBe(0);
      expect(result.stdout, event).toBe("");
      expect(hookCommand("agy", event).command).toBe(
        hookCommand("codex", event).command.replace(/ codex /, " agy "),
      );
    }
  });

  it.concurrent.for<[string, string]>([
    [
      "waits on a promise",
      "export async function runHook() { setInterval(() => {}, 1000); await new Promise(() => {}); }\n",
    ],
    [
      "answers, closes stdout and keeps running",
      'import { closeSync } from "node:fs"; export async function runHook() { process.stdout.write(\'{"decision":"allow"}\\n\', () => closeSync(1)); setInterval(() => {}, 1000); }\n',
    ],
    [
      "answers but keeps running",
      'export async function runHook() { process.stdout.write(\'{"decision":"allow"}\\n\'); setInterval(() => {}, 1000); }\n',
    ],
    [
      "blocks its event loop",
      'export async function runHook() { const end = Date.now() + 9_300; while (Date.now() < end); process.stdout.write(\'{"decision":"allow"}\\n\'); }\n',
    ],
  ])(
    "denies an Antigravity hook that %s before the agent's 10 second timeout",
    { timeout: 20_000 },
    async ([_name, source], context) => {
      const { installHook, run } = launcher(context);
      installHook(source);
      const started = Date.now();
      const result = await run("agy", "pre-edit");
      const elapsed = Date.now() - started;
      expect(result.status).toBe(0);
      expect(agyDecision(result.stdout)).toEqual({
        decision: "deny",
        reason: expect.stringContaining("did not decide within 8.5 seconds"),
      });
      expect(hookCommand("agy", "pre-edit").timeout).toBe(10);
      expect(elapsed).toBeLessThan(9_500);
    },
  );

  it("denies on Antigravity when Node.js cannot start", async (context) => {
    const { root, run } = launcher(context);
    const empty = path.join(root, "empty-bin");
    mkdirSync(empty);
    for (const event of ["pre-bash", "pre-edit"] as const) {
      const result = await run("agy", event, { PATH: empty });
      expect(result.status, `${event} ${result.stderr}`).toBe(0);
      expect(agyDecision(result.stdout)).toEqual({
        decision: "deny",
        reason: expect.stringContaining("od-harness hook could not run."),
      });
    }
    // Codex and Claude Code report the failed start to the agent instead.
    expect((await run("codex", "pre-bash", { PATH: empty })).status).not.toBe(0);
  });

  it.skipIf(process.platform === "win32")(
    "denies on Antigravity when the node on PATH is not executable",
    async (context) => {
      const { root, run } = launcher(context);
      const bin = path.join(root, "bin");
      mkdirSync(bin);
      writeFileSync(path.join(bin, "node"), "");
      chmodSync(path.join(bin, "node"), 0o644);
      for (const event of ["pre-bash", "pre-edit"] as const) {
        const result = await run("agy", event, { PATH: bin });
        expect(result.status, event).toBe(0);
        expect(agyDecision(result.stdout).reason).toContain("od-harness hook could not run.");
      }
    },
  );

  it("denies once on Antigravity when the supervisor itself is killed", async (context) => {
    const { installHook, run } = launcher(context);
    installHook(
      'export async function runHook() { process.kill(process.ppid, "SIGKILL"); await new Promise(() => {}); }\n',
    );
    const result = await run("agy", "pre-bash");
    expect(result.status).toBe(0);
    expect(agyDecision(result.stdout).reason).toContain("od-harness hook could not run.");
  });

  it.skipIf(process.platform === "win32")(
    "denies once on Antigravity when the supervisor is asked to stop",
    async (context) => {
      const { installHook, run } = launcher(context);
      // A pending promise alone lets Node exit before the supervisor handles the signal.
      installHook(
        'export async function runHook() { setInterval(() => {}, 1000); process.kill(process.ppid, "SIGTERM"); await new Promise(() => {}); }\n',
      );
      const result = await run("agy", "pre-edit");
      expect(result.status).toBe(0);
      expect(agyDecision(result.stdout)).toEqual({
        decision: "deny",
        reason: expect.stringContaining("od-harness hook was stopped."),
      });
    },
  );

  it("lets an answer finish writing when the supervisor is asked to stop", () => {
    // Runs the supervisor's own handlers against a stdout whose write has not completed yet.
    const command = hookCommand("agy", "pre-edit").command;
    const handlers = command.slice(
      command.indexOf("const finish="),
      command.indexOf("const timer="),
    );
    const proc = Object.assign(new EventEmitter(), {
      exits: [] as number[],
      exit(code: number) {
        proc.exits.push(code);
      },
      stdout: Object.assign(new EventEmitter(), {
        written: [] as string[],
        flush: undefined as (() => void) | undefined,
        write(value: string, callback: () => void) {
          proc.stdout.written.push(value);
          proc.stdout.flush = callback;
          return false;
        },
      }),
    });
    runInNewContext(`let done=false,reaped=false,child,timer;${handlers}finish("answer");`, {
      process: proc,
      clearTimeout: () => {},
      JSON,
    });
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) proc.emit(signal);
    expect(proc.exits).toEqual([]);
    expect(proc.stdout.written).toEqual(["answer"]);
    proc.stdout.flush?.();
    expect(proc.exits).toEqual([0]);
  });

  it("runs a nested Antigravity hook as a supervisor of its own", async (context) => {
    const { installHook, run } = launcher(context);
    const inner = mkdtempSync(path.join(tmpdir(), "od-harness-launcher-inner-"));
    try {
      mkdirSync(path.join(inner, ".agents"));
      writeFileSync(path.join(inner, "package.json"), JSON.stringify({ name: "inner" }));
      const dir = path.join(inner, "node_modules/@opendesignai/harness");
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        path.join(dir, "package.json"),
        JSON.stringify({ name: "@opendesignai/harness", exports: { "./hook": "./hook.mjs" } }),
      );
      writeFileSync(path.join(dir, "hook.mjs"), "export async function runHook() {}\n");
      installHook(
        [
          'import { spawnSync } from "node:child_process";',
          "export async function runHook() {",
          '  const shell = process.platform === "win32" ? process.env.NESTED_SHELL : "/bin/sh";',
          '  const args = process.platform === "win32" ? ["/d", "/s", "/c", process.env.NESTED_CMD] : ["-c", process.env.NESTED_CMD];',
          '  const inner = spawnSync(shell, args, { cwd: process.env.NESTED_CWD, input: "{}", encoding: "utf8", windowsVerbatimArguments: true });',
          '  process.stdout.write(JSON.stringify({ decision: "allow", reason: inner.stdout }) + "\\n");',
          "}",
          "",
        ].join("\n"),
      );
      const result = await run("agy", "pre-bash", {
        NESTED_CMD: hookCommand("agy", "pre-bash").command,
        NESTED_CWD: path.join(inner, ".agents"),
        NESTED_SHELL: SHELL_WINDOWS,
      });
      const outer = agyDecision(result.stdout);
      expect(outer.decision).toBe("allow");
      expect(agyDecision(outer.reason ?? "")).toEqual({
        decision: "deny",
        reason: expect.stringContaining("od-harness hook returned no decision."),
      });
    } finally {
      rmSync(inner, { recursive: true, force: true });
    }
  });
});
