// Fixed overhead that od-harness adds to agent calls, measured locally and deterministically:
// the generated context a model receives on every request (managed AGENTS.md block and skill
// descriptions), and for each hook event and agent the output bytes, the part the model reads
// and the wall time of the installed hook command. No model is called.
// Run after `pnpm build`:  node scripts/overhead.ts [--runs N] [--json] [--keep] [--repo <dir>]
// Token counts are estimates: ceil(characters / 4). "Model" bytes follow each agent's documented
// protocol: Claude Code and Codex `systemMessage` and Antigravity stderr are shown to the user,
// not the model (unverified on a live Codex). Each cell gets one untimed warm-up call.
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { hookCommand } from "../src/hook/runtime/launcher.ts";
import type { AgentKind, HookEventKind } from "../src/hook/types.ts";

const repo = path.resolve(import.meta.dirname, "..");
const cli = path.join(repo, "dist/cli.mjs");
const args = process.argv.slice(2);
const runsArg = args.indexOf("--runs");
const RUNS = runsArg === -1 ? 7 : Number(args[runsArg + 1]);
if (!Number.isInteger(RUNS) || RUNS < 1) throw new Error("--runs takes a positive integer");
const AGENTS: readonly AgentKind[] = ["cc", "codex", "agy"];

type Json = Record<string, unknown>;

function tokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function must(cmd: string, argv: string[], cwd: string, env?: NodeJS.ProcessEnv): string {
  const result = spawnSync(cmd, argv, { cwd, env, encoding: "utf8" });
  if (result.status !== 0)
    throw new Error(`${cmd} ${argv.join(" ")} failed: ${result.stderr}${result.stdout}`);
  return result.stdout;
}

const sandbox = realpathSync(mkdtempSync(path.join(tmpdir(), "od-harness-overhead-")));
const root = path.join(sandbox, "repo");
const temp = path.join(sandbox, "tmp");
mkdirSync(path.join(root, "node_modules/@opendesignai"), { recursive: true });
mkdirSync(temp, { mode: 0o700 });
const env: NodeJS.ProcessEnv = {
  ...process.env,
  PATH: [path.join(root, "node_modules/.bin"), process.env["PATH"]].join(path.delimiter),
  CLAUDE_PROJECT_DIR: root,
  OD_HARNESS_BASE: "",
  OD_HARNESS_HOOK_LOG: "1",
  TMPDIR: temp,
  TEMP: temp,
  TMP: temp,
};

function write(file: string, text: string): void {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), text);
}

function git(...argv: string[]): string {
  return must("git", argv, root, env);
}

function fixture(): void {
  const version = (JSON.parse(readFileSync(path.join(repo, "package.json"), "utf8")) as Json)[
    "version"
  ];
  // An installed copy of the package files, as npm and pnpm unpack them, with its dependencies.
  const installed = path.join(root, "node_modules/@opendesignai/harness");
  for (const item of ["package.json", "dist", "presets", "docs", "skills"])
    cpSync(path.join(repo, item), path.join(installed, item), { recursive: true });
  rmSync(path.join(installed, "docs/upstream"), { recursive: true, force: true });
  symlinkSync(path.join(repo, "node_modules"), path.join(installed, "node_modules"), "junction");
  symlinkSync(path.join(repo, "node_modules/oxlint"), path.join(root, "node_modules/oxlint"));
  mkdirSync(path.join(root, "node_modules/.bin"));
  symlinkSync(
    path.join(installed, "dist/cli.mjs"),
    path.join(root, "node_modules/.bin/od-harness"),
  );
  write(".gitignore", "node_modules/\n");
  write(
    "package.json",
    JSON.stringify({
      name: "fixture",
      packageManager: "pnpm@10.0.0",
      devDependencies: { "@opendesignai/harness": version },
    }),
  );
  write(".oxlintrc.json", JSON.stringify({ rules: { "no-console": "error" } }));
  write(
    ".harness/config.json",
    JSON.stringify({ hooks: { stopCommand: ["od-harness", "verify", "--quick"] } }),
  );
  write("src/a.ts", "export const a = 1;\n");
  write("src/AGENTS.md", "Read this before editing src files.\n");
  git("init", "-q", "-b", "main");
  must(process.execPath, [cli, "init"], root, env);
  must(process.execPath, [cli, "agents", "sync"], root, env);
  git("add", "-A");
  git("-c", "user.email=fixture@example.invalid", "-c", "user.name=fixture", "commit", "-qm", "x");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
}

function payload(agent: AgentKind, event: HookEventKind, session: string, tool?: Json): Json {
  const cwd = root;
  if (agent === "agy") {
    const base = { cwd, conversationId: session, workspacePaths: [root] };
    if (event === "stop")
      return {
        ...base,
        hookEventName: "Stop",
        executionNum: 0,
        fullyIdle: true,
        terminationReason: "NO_TOOL_CALL",
      };
    if (event === "session-start") return { ...base, hookEventName: "SessionStart" };
    const call = tool?.["command"]
      ? { id: "t1", name: "run_command", args: { CommandLine: tool["command"] } }
      : {
          id: "t1",
          name: "edit_file",
          args: { Path: tool?.["file"], Target: "1", Replacement: "2" },
        };
    return {
      ...base,
      hookEventName: event === "post-tool" ? "PostToolUse" : "PreToolUse",
      toolCall: call,
      ...(event === "post-tool" ? { result: "done", error: "" } : {}),
    };
  }
  const base = { cwd, session_id: session };
  if (event === "stop")
    return {
      ...base,
      hook_event_name: "Stop",
      stop_hook_active: false,
      turn_id: "r1",
      prompt_id: "r1",
    };
  if (event === "session-start")
    return { ...base, hook_event_name: "SessionStart", source: "startup" };
  const shell = typeof tool?.["command"] === "string";
  const file = String(tool?.["file"]);
  const input = shell
    ? { command: tool?.["command"] }
    : agent === "codex"
      ? { command: `*** Begin Patch\n*** Update File: ${file}\n@@\n-1\n+2\n*** End Patch` }
      : { file_path: path.join(root, file), old_string: "1", new_string: "2" };
  return {
    ...base,
    hook_event_name: event === "post-tool" ? "PostToolUse" : "PreToolUse",
    tool_use_id: "t1",
    tool_name: shell ? "Bash" : agent === "codex" ? "apply_patch" : "Edit",
    tool_input: input,
    ...(event === "post-tool" ? { tool_response: { stdout: "done" } } : {}),
  };
}

interface Call {
  stdout: string;
  stderr: string;
  status: number | null;
  ms: number;
}

function invoke(agent: AgentKind, event: HookEventKind, body: Json): Call {
  const command = hookCommand(agent, event);
  const argv = "args" in command ? [...command.args] : [];
  const start = process.hrtime.bigint();
  const result = spawnSync(command.command, argv, {
    cwd: agent === "agy" ? path.join(root, ".agents") : root,
    env,
    shell: !("args" in command),
    input: JSON.stringify(body),
    encoding: "utf8",
    timeout: 60_000,
  });
  const ms = Number(process.hrtime.bigint() - start) / 1e6;
  return { stdout: result.stdout, stderr: result.stderr, status: result.status, ms };
}

/** The text of a hook answer that reaches the model's context, by agent protocol. */
function modelVisible(agent: AgentKind, stdout: string, toolResult: string): string {
  if (!stdout.trim()) return "";
  const out = JSON.parse(stdout) as Json;
  const specific = (out["hookSpecificOutput"] ?? {}) as Json;
  const parts: unknown[] = [];
  if (agent === "agy") {
    parts.push(out["reason"]);
    const overwrite = out["overwriteResult"];
    if (typeof overwrite === "string")
      parts.push(overwrite.startsWith(toolResult) ? overwrite.slice(toolResult.length) : overwrite);
    for (const step of (out["injectSteps"] ?? []) as Json[])
      parts.push(((step["systemMessage"] ?? {}) as Json)["systemMessage"]);
  } else {
    parts.push(specific["additionalContext"], specific["permissionDecisionReason"]);
    if (out["decision"] === "block") parts.push(out["reason"]);
  }
  return parts.filter((part) => typeof part === "string").join("\n");
}

interface Sample {
  scenario: string;
  agent: AgentKind;
  stdoutBytes: number;
  stderrBytes: number;
  modelBytes: number;
  modelTokens: number;
  ms: number[];
  status: number | null;
}

const samples = new Map<string, Sample>();

function record(scenario: string, agent: AgentKind, call: Call, timed: boolean): void {
  if (call.status !== 0)
    throw new Error(`${scenario} (${agent}) exited ${call.status}: ${call.stderr}${call.stdout}`);
  if (/od-harness hook (?:error|warning)/.test(call.stdout + call.stderr))
    throw new Error(`${scenario} (${agent}) reported a hook failure: ${call.stdout}${call.stderr}`);
  if (!timed) return;
  const key = `${scenario}\0${agent}`;
  const visible = modelVisible(agent, call.stdout, "done");
  const sample = samples.get(key) ?? {
    scenario,
    agent,
    stdoutBytes: bytes(call.stdout),
    stderrBytes: bytes(call.stderr),
    modelBytes: bytes(visible),
    modelTokens: tokens(visible),
    ms: [],
    status: call.status,
  };
  sample.ms.push(call.ms);
  samples.set(key, sample);
}

function reset(): void {
  git("checkout", "-q", "--", ".");
  git("clean", "-qfd", "--", "src");
}

function run(agent: AgentKind, iteration: number): void {
  const session = (name: string) => `${name}-${agent}-${iteration}`;
  const step = (scenario: string, event: HookEventKind, id: string, tool?: Json) => {
    const call = invoke(agent, event, payload(agent, event, id, tool));
    record(scenario, agent, call, iteration > 0);
    return call;
  };
  // A session with no tool calls: session start and the Stop fast path.
  step("session-start", "session-start", session("idle"));
  step("stop: no change", "stop", session("idle"));
  // Read-only shell call.
  const shell = session("shell");
  step("pre-bash: git status", "pre-bash", shell, { command: "git status" });
  step("post-tool: shell, no write", "post-tool", shell, { command: "git status" });
  // Clean edit in a directory without AGENTS.md, then Stop runs the configured check.
  const edit = session("edit");
  step("pre-edit: new file", "pre-edit", edit, { file: "lib/b.ts" });
  write("lib/b.ts", "export const b = 2;\n");
  step("post-tool: clean edit", "post-tool", edit, { file: "lib/b.ts" });
  step("stop: runs check", "stop", edit);
  step("stop: repeat, unchanged", "stop", edit);
  reset();
  rmSync(path.join(root, "lib"), { recursive: true, force: true });
  // Edit below a scoped AGENTS.md, the agent runs verify, Stop reuses its receipt.
  const scoped = session("scoped");
  step("pre-edit: existing file", "pre-edit", scoped, { file: "src/a.ts" });
  write("src/a.ts", "export const a = 2;\n");
  step("post-tool: edit below AGENTS.md", "post-tool", scoped, { file: "src/a.ts" });
  must("od-harness", ["verify", "--quick"], root, env);
  step("stop: reuses receipt", "stop", scoped);
  reset();
  // What the model reads when a hook intervenes: a denied push and a lint finding.
  const finding = session("finding");
  step("pre-bash: denied push", "pre-bash", finding, { command: "git push origin main" });
  write("src/a.ts", "console.log(1);\n");
  step("post-tool: lint finding", "post-tool", finding, { file: "src/a.ts" });
  reset();
}

/**
 * Read-only events against an existing checkout (`--repo <dir>`, its root), for Claude Code with
 * the hook module loaded from this build: the launcher and the Antigravity supervisor are left
 * out, so the times isolate the part that grows with the repository. Git runs without optional
 * locks, so the checkout's index is not rewritten.
 */
function checkout(dir: string): { scenario: string; medianMs: number; maxMs: number }[] {
  const target = realpathSync(dir);
  const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: target, encoding: "utf8" });
  if (top.status !== 0 || realpathSync(top.stdout.trim()) !== target)
    throw new Error(`--repo must be the root of a Git checkout: ${dir}`);
  const hook = pathToFileURL(path.join(repo, "dist/hook.mjs")).href;
  const once = (event: HookEventKind, body: Json): number => {
    const start = process.hrtime.bigint();
    const result = spawnSync(
      process.execPath,
      [
        "-e",
        `import(${JSON.stringify(hook)}).then((m) => m.runHook("cc", ${JSON.stringify(event)}))`,
      ],
      {
        cwd: target,
        env: { ...env, CLAUDE_PROJECT_DIR: target, GIT_OPTIONAL_LOCKS: "0" },
        input: JSON.stringify({ ...body, cwd: target }),
        encoding: "utf8",
      },
    );
    // These events allow on the happy path, which Claude Code receives as no output. Session
    // start may also note a checkout without an installed harness.
    const quiet =
      result.stdout === "" ||
      (event === "session-start" && !/od-harness hook (?:error|warning)/.test(result.stdout));
    if (result.status !== 0 || !quiet)
      throw new Error(`${event} did not allow: ${result.stderr}${result.stdout}`);
    return Number(process.hrtime.bigint() - start) / 1e6;
  };
  const times: Record<string, number[]> = {};
  let warm = false;
  const add = (scenario: string, ms: number) => {
    if (warm) (times[scenario] ??= []).push(ms);
  };
  for (let i = 0; i <= RUNS; i++) {
    const session = `checkout-${i}`;
    const shell = {
      session_id: session,
      tool_use_id: "t1",
      tool_name: "Bash",
      tool_input: { command: "git status" },
    };
    add("session-start", once("session-start", { session_id: session }));
    add("pre-bash: git status", once("pre-bash", shell));
    add("post-tool: shell, no write", once("post-tool", shell));
    add("stop: no change", once("stop", { session_id: `${session}-idle` }));
    warm = true;
  }
  return Object.entries(times).map(([scenario, values]) => ({
    scenario,
    medianMs: Math.round(median(values)),
    maxMs: Math.round(Math.max(...values)),
  }));
}

function median(values: number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = sorted.length / 2;
  return Number.isInteger(middle)
    ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
    : (sorted[Math.floor(middle)] ?? 0);
}

function staticContext(): Json {
  const block = readFileSync(path.join(root, "AGENTS.md"), "utf8");
  const description = (file: string) =>
    /^description:\s*(.*)$/m.exec(readFileSync(path.join(root, file), "utf8"))?.[1] ?? "";
  const skills = ["od-feature-intake", "od-pre-pr-review"].map((name) => {
    const text = `${name}: ${description(`.claude/skills/${name}/SKILL.md`)}`;
    return { name, bytes: bytes(text), tokens: tokens(text) };
  });
  const quick = median(
    Array.from({ length: RUNS }, () => {
      const start = process.hrtime.bigint();
      must("od-harness", ["verify", "--quick"], root, env);
      return Number(process.hrtime.bigint() - start) / 1e6;
    }),
  );
  return {
    agentsBlock: { bytes: bytes(block), tokens: tokens(block) },
    skills,
    verifyQuickMs: Math.round(quick),
  };
}

function measureFixture(): void {
  fixture();
  for (let i = 0; i <= RUNS; i++) for (const agent of AGENTS) run(agent, i);
  const context = staticContext();
  const rows = [...samples.values()].map((sample) => ({
    scenario: sample.scenario,
    agent: sample.agent,
    status: sample.status,
    stdoutBytes: sample.stdoutBytes,
    stderrBytes: sample.stderrBytes,
    modelBytes: sample.modelBytes,
    modelTokens: sample.modelTokens,
    medianMs: Math.round(median(sample.ms)),
    maxMs: Math.round(Math.max(...sample.ms)),
  }));
  if (args.includes("--json")) {
    process.stdout.write(`${JSON.stringify({ runs: RUNS, context, rows }, null, 2)}\n`);
    return;
  }
  process.stdout.write(`runs per cell: ${RUNS}\n${JSON.stringify(context, null, 2)}\n\n`);
  process.stdout.write(
    "| scenario | agent | stdout B | stderr B | model B | model tok | median ms | max ms |\n|---|---|---:|---:|---:|---:|---:|---:|\n",
  );
  for (const row of rows)
    process.stdout.write(
      `| ${row.scenario} | ${row.agent} | ${row.stdoutBytes} | ${row.stderrBytes} | ${row.modelBytes} | ${row.modelTokens} | ${row.medianMs} | ${row.maxMs} |\n`,
    );
}

const repoArg = args.indexOf("--repo");
try {
  if (repoArg === -1) {
    measureFixture();
  } else {
    const dir = args[repoArg + 1];
    if (!dir) throw new Error("--repo takes a directory");
    process.stdout.write(`${JSON.stringify({ runs: RUNS, checkout: checkout(dir) }, null, 2)}\n`);
  }
} finally {
  if (args.includes("--keep")) process.stderr.write(`kept ${sandbox}\n`);
  else rmSync(sandbox, { recursive: true, force: true });
}
