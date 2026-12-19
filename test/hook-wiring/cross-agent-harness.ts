// Runs one corpus case through the hook command that each agent's installed settings route the
// tool to, and reduces the answer and the decision log record to a form the agents can be
// compared on. Every reduction checks the agent's wire format first, so a malformed answer fails
// instead of collapsing into a valid one.
import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { AGY_SETTINGS, CODEX_SETTINGS, claudeSettings } from "../../src/cli/agent-hooks.ts";
import { childEnv } from "../../src/cli/child-env.ts";
import type { AgentKind } from "../../src/hook/types.ts";
import type { Answer, CorpusCase } from "./cross-agent-corpus.ts";
import { measure } from "./hook-timing.ts";
import { runHookProcess, type HookResult, type ProcessTiming } from "./run-hook.ts";

const entry = new URL("../../src/hook/runtime/index.ts", import.meta.url);

export interface Observation {
  /** What the agent was told: allow, deny, ask, or allow with a notice. */
  readonly decision: Answer;
  /** The reason or notice text the agent reads, if any. */
  readonly text: string;
  /** The decision log record without its time and agent. */
  readonly audit: Record<string, unknown>;
}

/** Post-tool or Stop feedback reduced to what every agent shows. */
export interface Feedback {
  readonly decision: "allow" | "block" | "notice";
  readonly text: string;
}

type Phase = "PreToolUse" | "PostToolUse" | "Stop";
type Json = Record<string, unknown>;

interface Hook {
  readonly command: string;
  readonly args: readonly string[] | undefined;
}

const SETTINGS: Readonly<Record<AgentKind, Json>> = {
  cc: (claudeSettings(undefined, "settings")["hooks"] ?? {}) as Json,
  codex: CODEX_SETTINGS.hooks,
  agy: AGY_SETTINGS["od-harness"] ?? {},
};

const TOOLS = {
  cc: { shell: "Bash", replace: "Edit", create: "Write" },
  codex: { shell: "Bash", replace: "apply_patch", create: "apply_patch" },
  agy: { shell: "run_command", replace: "edit_file", create: "write_file" },
} as const;

/** The hook the agent's generated settings run for this tool, as `init` installs it. */
function route(agent: AgentKind, phase: Phase, tool: string | null): Hook {
  const groups = (SETTINGS[agent][phase] ?? []) as Json[];
  for (const group of groups) {
    const matcher = group["matcher"];
    if (tool !== null && typeof matcher === "string" && !new RegExp(`^(?:${matcher})$`).test(tool))
      continue;
    const hook = (Array.isArray(group["hooks"]) ? group["hooks"][0] : group) as Json;
    if (typeof hook["command"] === "string")
      return { command: hook["command"], args: hook["args"] as string[] | undefined };
  }
  throw new Error(`${agent} settings route no ${phase} hook for ${tool ?? "Stop"}`);
}

function toolOf(agent: AgentKind, item: CorpusCase): string {
  if (item.command !== undefined) return TOOLS[agent].shell;
  return TOOLS[agent][item.edit?.kind ?? "replace"];
}

export class Fixture {
  readonly sandbox: string = realpathSync(mkdtempSync(path.join(tmpdir(), "od-harness-cross-")));
  readonly root: string = path.join(this.sandbox, "repo");
  readonly tmp: string = path.join(this.sandbox, "tmp");
  private seen = 0;
  private readonly timingDir = childEnv({})["OD_HARNESS_TEST_TIMINGS"];
  private readonly coldShell: "cmd" | "powershell" | undefined;
  mode = "default";
  private calls = { cc: 0, codex: 0 };

  constructor(template?: Fixture, coldShell?: "cmd" | "powershell") {
    this.coldShell = coldShell;
    mkdirSync(this.root);
    mkdirSync(this.tmp, { mode: 0o700 });
    this.write(
      "node_modules/@opendesignai/harness/package.json",
      JSON.stringify({
        name: "@opendesignai/harness",
        version: "1.0.0",
        exports: { "./hook": "./hook.mjs", "./package.json": "./package.json" },
      }),
    );
    const probe = new URL("./timing-probe.ts", import.meta.url);
    this.write(
      "node_modules/@opendesignai/harness/hook.mjs",
      this.timingDir
        ? `export async function runHook(a,e) {
            const target = a !== "agy" && e.startsWith("pre-") ? ${JSON.stringify(probe.href)} : ${JSON.stringify(entry.href)};
            return (await import(target)).runHook(a,e);
          }`
        : `export { runHook } from ${JSON.stringify(entry.href)}`,
    );
    const oxlint = createRequire(import.meta.url).resolve("oxlint/package.json");
    symlinkSync(path.dirname(oxlint), path.join(this.root, "node_modules/oxlint"), "junction");
    this.write(".gitignore", "node_modules/\n");
    this.write(
      "package.json",
      JSON.stringify({ name: "fixture", devDependencies: { "@opendesignai/harness": "1.0.0" } }),
    );
    this.write(".oxlintrc.json", JSON.stringify({ rules: { "no-console": "error" } }));
    this.write(".harness/config.json", "{}\n");
    this.write("oxlint-suppressions.json", "{}\n");
    this.write(".codex/hooks.json", "{}\n");
    this.write(".claude/settings.json", "{}\n");
    this.write(".claude/skills/od-pre-pr-review/SKILL.md", "a\n");
    this.write(
      "AGENTS.md",
      "Intro\n<!-- od-harness:begin v1 sha256=0 -->\nrules\n<!-- od-harness:end -->\n",
    );
    this.write("src/example.ts", "export const value = 1;\n");
    this.write("src/example.test.ts", "expect(1)\n");
    symlinkSync("../oxlint-suppressions.json", path.join(this.root, "src/link.json"));
    mkdirSync(path.join(this.root, ".agents"));
    if (template) {
      // Only copy Git metadata. Recreate relative symlinks and the Oxlint junction above.
      cpSync(path.join(template.root, ".git"), path.join(this.root, ".git"), { recursive: true });
      return;
    }
    this.git("init", "-q", "-b", "feat/x");
    this.git("config", "user.email", "fixture@example.invalid");
    this.git("config", "user.name", "fixture");
    this.git("add", ".");
    this.git("commit", "-qm", "initial");
    this.git("update-ref", "refs/remotes/origin/main", "HEAD");
  }

  write(file: string, contents: string): void {
    const target = path.join(this.root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, contents);
  }

  git(...args: string[]): void {
    execFileSync("git", args, { cwd: this.root, stdio: "pipe" });
  }

  dispose(): void {
    // A timed-out Windows shell can leave its child holding a directory handle briefly.
    rmSync(this.sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  /** The agent's own payload for a call; paths keep their `..` segments as written. */
  payload(agent: AgentKind, item: CorpusCase): Json {
    const cwd = item.cwd ? `${this.root}/${item.cwd}` : this.root;
    const id = `${item.id}-${agent}`;
    const tool = toolOf(agent, item);
    if (item.command !== undefined) {
      return agent === "agy"
        ? {
            cwd,
            conversationId: "corpus",
            toolCall: { id, name: tool, args: { CommandLine: item.command } },
          }
        : {
            cwd,
            session_id: "corpus",
            tool_use_id: id,
            tool_name: tool,
            tool_input: { command: item.command },
          };
    }
    const file = item.file ?? "";
    const edit = item.edit;
    const absolute = `${cwd}/${file}`;
    if (agent === "codex") {
      const body =
        edit?.kind === "create"
          ? `*** Add File: ${file}\n${edit.content
              .split("\n")
              .filter(Boolean)
              .map((line) => `+${line}`)
              .join("\n")}`
          : `*** Update File: ${file}\n@@\n-${edit?.old}\n+${edit?.new}`;
      const command = `*** Begin Patch\n${body}\n*** End Patch`;
      return {
        cwd,
        session_id: "corpus",
        tool_use_id: id,
        tool_name: tool,
        tool_input: { command },
      };
    }
    if (agent === "agy") {
      const args =
        edit?.kind === "create"
          ? { Path: absolute, Content: edit.content }
          : { Path: absolute, Target: edit?.old, Replacement: edit?.new };
      return { cwd, conversationId: "corpus", toolCall: { id, name: tool, args } };
    }
    const input =
      edit?.kind === "create"
        ? { file_path: absolute, content: edit.content }
        : { file_path: absolute, old_string: edit?.old, new_string: edit?.new };
    return { cwd, session_id: "corpus", tool_use_id: id, tool_name: tool, tool_input: input };
  }

  run(agent: AgentKind, hook: Hook, payload: Json, timing?: ProcessTiming): Promise<HookResult> {
    return runHookProcess(hook.command, hook.args ? [...hook.args] : [], {
      ...(timing && { timing }),
      shell: hook.args === undefined,
      cwd: agent === "agy" ? path.join(this.root, ".agents") : this.root,
      env: childEnv({
        CLAUDE_PROJECT_DIR: this.root,
        OD_HARNESS_BASE: "",
        ...(this.coldShell && { NODE_COMPILE_CACHE: path.join(this.tmp, "compile") }),
        TMPDIR: this.tmp,
        TEMP: this.tmp,
        TMP: this.tmp,
      }),
      input: JSON.stringify(payload),
      encoding: "utf8",
      timeout: hook.command === "powershell.exe" ? 45_000 : 15_000,
    });
  }

  /** A pre-tool call: the answer the agent gets and the decision log record it leaves. */
  observe(agent: AgentKind, item: CorpusCase): Promise<Observation> {
    return this.observeWith(agent, item, {});
  }

  /** `observe` with fields of the agent's payload replaced. */
  async observeWith(agent: AgentKind, item: CorpusCase, fields: Json): Promise<Observation> {
    const payload = { ...this.payload(agent, item), ...fields };
    const event =
      agent === "agy" ? { hookEventName: "PreToolUse" } : { hook_event_name: "PreToolUse" };
    let hook = route(agent, "PreToolUse", toolOf(agent, item));
    if (agent === "codex" && this.coldShell === "powershell") {
      // Reserve stdin for the real payload. Pass the generated command unchanged.
      const encoded = Buffer.from(hook.command + "\nexit $LASTEXITCODE", "utf16le").toString(
        "base64",
      );
      hook = {
        command: "powershell.exe",
        args: ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      };
    }
    const run = (timing?: ProcessTiming) => this.run(agent, hook, { ...payload, ...event }, timing);
    const observe = (result: HookResult) => {
      if (result.status !== 0 || result.stderr !== "")
        throw new Error(`${agent} ${item.id}: exit ${result.status}, stderr ${result.stderr}`);
      return { ...answer(agent, result.stdout), audit: this.nextRecord(agent) };
    };
    if (!this.timingDir || agent === "agy") return observe(await run());
    const launcher =
      agent === "cc" ? "exec" : (this.coldShell ?? (process.platform === "win32" ? "cmd" : "sh"));

    return measure(
      this.timingDir,
      this.tmp,
      { agent, id: item.id, mode: this.mode, launcher, call: ++this.calls[agent] },
      run,
      observe,
    );
  }

  /** A post-tool call for the same case, with "done" as the tool's own result. */
  async after(agent: AgentKind, item: CorpusCase): Promise<Feedback> {
    const payload = this.payload(agent, item);
    const result = await this.run(
      agent,
      route(agent, "PostToolUse", toolOf(agent, item)),
      agent === "agy"
        ? { ...payload, hookEventName: "PostToolUse", result: "done", error: "" }
        : { ...payload, hook_event_name: "PostToolUse", tool_response: { stdout: "done" } },
    );
    return feedback(agent, result);
  }

  async stop(agent: AgentKind, active: boolean, round = "r1"): Promise<Feedback> {
    const result = await this.run(
      agent,
      route(agent, "Stop", null),
      agent === "agy"
        ? {
            cwd: this.root,
            conversationId: "corpus",
            hookEventName: "Stop",
            executionNum: Number(active),
            fullyIdle: true,
            terminationReason: "NO_TOOL_CALL",
            lastUserInput: round,
          }
        : {
            cwd: this.root,
            session_id: "corpus",
            hook_event_name: "Stop",
            stop_hook_active: active,
            prompt_id: round,
            turn_id: round,
          },
    );
    return feedback(agent, result);
  }

  /** The one record this call appended, after checking its agent and time. */
  private nextRecord(agent: AgentKind): Json {
    const dir = readdirSync(this.tmp).find((name) => name.startsWith("od-harness"));
    const lines = dir
      ? readdirSync(path.join(this.tmp, dir))
          .filter((name) => name.startsWith("decisions-"))
          .toSorted()
          .flatMap((name) =>
            readFileSync(path.join(this.tmp, dir, name), "utf8")
              .split("\n")
              .filter(Boolean),
          )
      : [];
    if (lines.length !== this.seen + 1)
      throw new Error(
        `${agent}: expected one new decision record, found ${lines.length - this.seen}`,
      );
    this.seen = lines.length;
    const { time, agent: recorded, ...rest } = JSON.parse(lines.at(-1) ?? "{}") as Json;
    if (recorded !== agent || typeof time !== "string" || Number.isNaN(Date.parse(time)))
      throw new Error(
        `${agent}: decision record has agent ${String(recorded)} and time ${String(time)}`,
      );
    return rest;
  }
}

const CODEX_FORBIDDEN = ["continue", "stopReason", "suppressOutput"];

function answer(agent: AgentKind, stdout: string): Pick<Observation, "decision" | "text"> {
  if (agent === "agy") {
    // Antigravity needs one explicit allow or deny object; `{}` or `ask` would be a defect.
    const out = JSON.parse(stdout) as Json;
    const reason = typeof out["reason"] === "string" ? out["reason"] : "";
    if (out["decision"] === "deny") return { decision: "deny", text: reason };
    if (out["decision"] !== "allow") throw new Error(`agy answered ${stdout}`);
    return reason ? { decision: "notice", text: reason } : { decision: "allow", text: "" };
  }
  if (!stdout.trim()) return { decision: "allow", text: "" };
  const out = JSON.parse(stdout) as Json;
  const specific = (out["hookSpecificOutput"] ?? {}) as Json;
  if (specific["hookEventName"] !== "PreToolUse") throw new Error(`${agent} answered ${stdout}`);
  if (
    agent === "codex" &&
    (specific["permissionDecision"] === "ask" || CODEX_FORBIDDEN.some((key) => key in out))
  )
    throw new Error(`codex answered with an unsupported field: ${stdout}`);
  const permission = specific["permissionDecision"];
  if (permission === "deny" || permission === "ask")
    return { decision: permission, text: String(specific["permissionDecisionReason"] ?? "") };
  const context = specific["additionalContext"];
  if (typeof context !== "string" || out["systemMessage"] !== context)
    throw new Error(`${agent} answered ${stdout}`);
  return { decision: "notice", text: context };
}

function feedback(agent: AgentKind, result: HookResult): Feedback {
  if (result.status !== 0) throw new Error(`${agent}: exit ${result.status}, ${result.stderr}`);
  const out = (result.stdout.trim() ? JSON.parse(result.stdout) : {}) as Json;
  const reason = typeof out["reason"] === "string" ? out["reason"] : "";
  if (out["decision"] === (agent === "agy" ? "continue" : "block"))
    return { decision: "block", text: reason };
  if (out["decision"] !== undefined) throw new Error(`${agent} answered ${result.stdout}`);
  const overwrite = out["overwriteResult"];
  let notice: string;
  if (typeof overwrite === "string") {
    // The tool's own result must survive, with the feedback appended.
    if (!overwrite.startsWith("done\n\n"))
      throw new Error(`agy dropped the tool result: ${overwrite}`);
    notice = overwrite.slice("done\n\n".length);
  } else if (agent === "agy") {
    notice = result.stderr.trim();
  } else {
    const specific = (out["hookSpecificOutput"] ?? {}) as Json;
    const context = specific["additionalContext"];
    notice = String(context ?? out["systemMessage"] ?? "");
    if (context !== undefined && context !== out["systemMessage"])
      throw new Error(`${agent} answered ${result.stdout}`);
  }
  return notice ? { decision: "notice", text: notice } : { decision: "allow", text: "" };
}
