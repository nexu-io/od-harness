import { execFileSync, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach } from "vitest";
import { childEnv } from "../../src/cli/child-env.ts";
import { hookCommand } from "../../src/hook/runtime/launcher.ts";
import type { AgentKind, HookEventKind } from "../../src/hook/types.ts";

const entry = new URL("../../src/hook/runtime/index.ts", import.meta.url);
export const cliEntry: URL = new URL("../../src/cli/index.ts", import.meta.url);
const emptyPatch =
  "*** Begin Patch\n*** Update File: src/example.ts\n@@\n-old\n+new\n*** End Patch";
export const css = "export const version = 1;\n";
export let sandbox: string;
export let root: string;
export let pkg: string;
export let tmp: string;

export function git(...args: string[]): void {
  execFileSync("git", args, { cwd: root, stdio: "pipe" });
}

export function write(file: string, contents: string): void {
  const target = path.join(root, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, contents);
}

export function hooks(config: Record<string, unknown>): void {
  write(".harness/config.json", JSON.stringify({ hooks: config }));
}

// Vitest isolates files. Within each file the cases are serial, including those that
// temporarily change the environment. Only the pristine repository is reused.
let template: string;
beforeAll(() => {
  template = mkdtempSync(path.join(tmpdir(), "od-harness-template-"));
  root = template;

  mkdirSync(path.join(root, ".agents"));
  write(
    "node_modules/@opendesignai/harness/package.json",
    JSON.stringify({
      name: "@opendesignai/harness",
      version: "1.0.0",
      exports: { "./hook": "./hook.mjs", "./package.json": "./package.json" },
    }),
  );
  write(
    "node_modules/@opendesignai/harness/hook.mjs",
    `export { runHook } from ${JSON.stringify(entry.href)}`,
  );
  write(".gitignore", "node_modules/\n");
  write(
    "package.json",
    JSON.stringify({ name: "fixture", devDependencies: { "@opendesignai/harness": "1.0.0" } }),
  );
  write(".oxlintrc.json", JSON.stringify({ rules: { "no-console": "error" } }));
  write("src/example.ts", css);
  write("src/AGENTS.md", "Read this before editing src files.\n");
  git("init", "-q", "-b", "main");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "user.name", "fixture");
  git("add", ".");
  git("commit", "-qm", "initial");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
});

afterAll(() => rmSync(template, { recursive: true, force: true }));

beforeEach(() => {
  sandbox = mkdtempSync(path.join(tmpdir(), "od-harness-wiring-"));
  root = path.join(sandbox, "repo");
  tmp = path.join(sandbox, "tmp");
  mkdirSync(tmp);
  cpSync(template, root, { recursive: true });
  pkg = path.join(root, "node_modules/@opendesignai/harness");
  const manifest = createRequire(import.meta.url).resolve("oxlint/package.json");
  symlinkSync(path.dirname(manifest), path.join(root, "node_modules/oxlint"), "junction");
});
afterEach(() => rmSync(sandbox, { recursive: true, force: true }));

export function invocation(
  agent: AgentKind,
  event: HookEventKind,
  cwd?: string,
): {
  executable: string;
  args: string[];
  options: { shell: boolean; cwd: string; env: NodeJS.ProcessEnv };
} {
  const config = hookCommand(agent, event);
  return {
    executable: config.command,
    args: "args" in config ? [...config.args] : [],
    options: {
      shell: !("args" in config),
      cwd: cwd ?? (agent === "agy" ? path.join(root, ".agents") : root),
      env: childEnv({
        CLAUDE_PROJECT_DIR: root,
        OD_HARNESS_BASE: "",
        PATH: [path.join(root, "node_modules/.bin"), childEnv({}).PATH].join(path.delimiter),
        TMPDIR: tmp,
        TEMP: tmp,
        TMP: tmp,
      }),
    },
  };
}

export function invoke(
  agent: AgentKind,
  event: HookEventKind,
  payload: unknown,
  cwd?: string,
): { status: number | null; stderr: string; output: Record<string, unknown> } {
  const { executable, args, options } = invocation(agent, event, cwd);
  const result = spawnSync(executable, args, {
    ...options,
    input: typeof payload === "string" ? payload : JSON.stringify(payload),
    encoding: "utf8",
    timeout: 12_000,
  });
  return {
    status: result.status,
    stderr: result.stderr,
    output: result.stdout ? (JSON.parse(result.stdout) as Record<string, unknown>) : {},
  };
}

export function decision(result: ReturnType<typeof invoke>): unknown {
  return (
    result.output["decision"] ??
    (result.output["hookSpecificOutput"] as { permissionDecision?: string } | undefined)
      ?.permissionDecision ??
    "allow"
  );
}

export function bash(
  agent: AgentKind,
  command: string,
  cwd: string = root,
  id = "call-1",
): Record<string, unknown> {
  return agent === "agy"
    ? {
        cwd,
        conversationId: "fixture-session",
        toolCall: { id, name: "run_command", args: { CommandLine: command } },
      }
    : {
        cwd,
        session_id: "fixture-session",
        tool_use_id: id,
        tool_name: "Bash",
        tool_input: { command },
      };
}

export function edit(agent: AgentKind, file = "src/example.ts"): Record<string, unknown> {
  if (agent === "agy") {
    return {
      cwd: root,
      conversationId: "fixture-session",
      hookEventName: "PostToolUse",
      result: "Edit completed successfully.",
      error: "",
      toolCall: {
        id: "a-1",
        name: "edit_file",
        args: { Path: file, Target: "old", Replacement: "new" },
      },
    };
  }
  return {
    cwd: root,
    session_id: "fixture-session",
    hook_event_name: "PostToolUse",
    tool_use_id: "c-1",
    tool_name: agent === "codex" ? "apply_patch" : "Write",
    tool_input: agent === "codex" ? { command: emptyPatch } : { file_path: file, content: "new" },
  };
}

export function stop(agent: AgentKind, active = false, idle = true): Record<string, unknown> {
  return agent === "agy"
    ? {
        cwd: root,
        conversationId: "fixture-session",
        hookEventName: "Stop",
        continuationActive: false,
        executionNum: Number(active),
        fullyIdle: idle,
        terminationReason: "NO_TOOL_CALL",
      }
    : {
        cwd: root,
        session_id: "fixture-session",
        hook_event_name: "Stop",
        stop_hook_active: active,
      };
}

export function dirtyForStop(script: string, agent: AgentKind = "cc"): void {
  hooks({ stopCommand: [process.execPath, "-e", script] });
  write("src/example.ts", "export const version = 2;\n");
  invoke(agent, "post-tool", edit(agent));
}

export function verifyForStop(
  args: string[],
  run = "echo checked >> node_modules/checks",
  command: string[] = ["od-harness"],
  extraHooks: Record<string, unknown> = {},
): void {
  const shim = "node_modules/.bin/od-harness";
  if (process.platform === "win32") {
    write(`${shim}.cmd`, `@"${process.execPath}" "${fileURLToPath(cliEntry)}" %*\r\n`);
  } else {
    write(shim, `#!/usr/bin/env node\nimport(${JSON.stringify(cliEntry.href)});\n`);
    chmodSync(path.join(root, shim), 0o755);
  }
  write(
    ".harness/config.json",
    JSON.stringify({
      hooks: { stopCommand: [...command, "verify", ...args], ...extraHooks },
      verify: {
        lint: false,
        size: false,
        ratchet: false,
        extra: [{ id: "count", run, quick: true }],
      },
    }),
  );
  write("src/example.ts", "export const version = 2;\n");
  invoke("cc", "post-tool", edit("cc"));
}

export function standaloneVerify(...args: string[]): SpawnSyncReturns<string> {
  return verifyIn(root, ...args);
}

export function verifyIn(cwd: string, ...args: string[]): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [fileURLToPath(cliEntry), "verify", ...args], {
    ...invocation("cc", "stop", cwd).options,
    encoding: "utf8",
  });
}

export function receiptPath(worktree: string = root): string {
  const uid = process.getuid?.();
  const key = createHash("sha256").update(realpathSync.native(worktree)).digest("hex");
  return path.join(
    tmp,
    uid === undefined ? "od-harness" : `od-harness-${uid}`,
    `verify-${key}.json`,
  );
}
