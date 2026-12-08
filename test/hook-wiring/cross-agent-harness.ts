// Runs one corpus case through each agent's installed hook command and reduces the answer and the
// decision log record to a form the agents can be compared on.
import { execFileSync, spawnSync, type SpawnSyncReturns } from "node:child_process";
import {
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
import { childEnv } from "../../src/cli/child-env.ts";
import { hookCommand } from "../../src/hook/runtime/launcher.ts";
import type { AgentKind, HookEventKind } from "../../src/hook/types.ts";
import type { CorpusCase } from "./cross-agent-corpus.ts";

const entry = new URL("../../src/hook/runtime/index.ts", import.meta.url);

export interface Observation {
  /** What the agent was told: allow, deny, ask, or allow with a notice. */
  readonly decision: "allow" | "deny" | "ask" | "notice";
  /** The reason or notice text the agent reads, if any. */
  readonly text: string;
  readonly exitCode: number | null;
  /** The decision log record without its time and agent. */
  readonly audit: Record<string, unknown> | null;
}

/** Post-tool or Stop feedback reduced to what every agent shows the model. */
export interface Feedback {
  readonly decision: "allow" | "block" | "notice";
  readonly text: string;
  readonly exitCode: number | null;
}

export class Fixture {
  readonly sandbox: string = realpathSync(mkdtempSync(path.join(tmpdir(), "od-harness-cross-")));
  readonly root: string = path.join(this.sandbox, "repo");
  readonly tmp: string = path.join(this.sandbox, "tmp");
  private seen = 0;

  constructor() {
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
    this.write(
      "node_modules/@opendesignai/harness/hook.mjs",
      `export { runHook } from ${JSON.stringify(entry.href)}`,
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
    mkdirSync(path.join(this.root, ".agents"));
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
    rmSync(this.sandbox, { recursive: true, force: true });
  }

  payload(agent: AgentKind, item: CorpusCase): Record<string, unknown> {
    const root = this.root;
    const id = `${item.id}-${agent}`;
    if (item.command !== undefined) {
      return agent === "agy"
        ? {
            cwd: root,
            conversationId: "corpus",
            hookEventName: "PreToolUse",
            toolCall: { id, name: "run_command", args: { CommandLine: item.command } },
          }
        : {
            cwd: root,
            session_id: "corpus",
            hook_event_name: "PreToolUse",
            tool_use_id: id,
            tool_name: "Bash",
            tool_input: { command: item.command },
          };
    }
    const file = item.file ?? "";
    const edit = item.edit;
    const absolute = path.resolve(root, file);
    if (agent === "codex") {
      const body =
        edit?.kind === "create"
          ? `*** Add File: ${file}\n${edit.content
              .split("\n")
              .filter(Boolean)
              .map((line) => `+${line}`)
              .join("\n")}`
          : `*** Update File: ${file}\n@@\n-${edit?.old}\n+${edit?.new}`;
      return {
        cwd: root,
        session_id: "corpus",
        hook_event_name: "PreToolUse",
        tool_use_id: id,
        tool_name: "apply_patch",
        tool_input: { command: `*** Begin Patch\n${body}\n*** End Patch` },
      };
    }
    if (agent === "agy") {
      const call =
        edit?.kind === "create"
          ? { name: "write_file", args: { Path: absolute, Content: edit.content } }
          : {
              name: "edit_file",
              args: { Path: absolute, Target: edit?.old, Replacement: edit?.new },
            };
      return {
        cwd: root,
        conversationId: "corpus",
        hookEventName: "PreToolUse",
        toolCall: { id, ...call },
      };
    }
    const input =
      edit?.kind === "create"
        ? { tool_name: "Write", tool_input: { file_path: absolute, content: edit.content } }
        : {
            tool_name: "Edit",
            tool_input: { file_path: absolute, old_string: edit?.old, new_string: edit?.new },
          };
    return {
      cwd: root,
      session_id: "corpus",
      hook_event_name: "PreToolUse",
      tool_use_id: id,
      ...input,
    };
  }

  run(
    agent: AgentKind,
    event: HookEventKind,
    payload: Record<string, unknown>,
  ): SpawnSyncReturns<string> {
    const config = hookCommand(agent, event);
    return spawnSync(config.command, "args" in config ? [...config.args] : [], {
      shell: !("args" in config),
      cwd: agent === "agy" ? path.join(this.root, ".agents") : this.root,
      env: childEnv({
        CLAUDE_PROJECT_DIR: this.root,
        OD_HARNESS_BASE: "",
        TMPDIR: this.tmp,
        TEMP: this.tmp,
        TMP: this.tmp,
      }),
      input: JSON.stringify(payload),
      encoding: "utf8",
      timeout: 15_000,
    });
  }

  /** A pre-tool call: the answer the agent gets and the decision log record it leaves. */
  observe(agent: AgentKind, item: CorpusCase): Observation {
    const event = item.command === undefined ? "pre-edit" : "pre-bash";
    const result = this.run(agent, event, this.payload(agent, item));
    return { ...answer(agent, result.stdout), exitCode: result.status, audit: this.nextRecord() };
  }

  /** A post-tool call for the same case, with "done" as the tool's own result. */
  after(agent: AgentKind, item: CorpusCase): Feedback {
    const payload = this.payload(agent, item);
    const result = this.run(
      agent,
      "post-tool",
      agent === "agy"
        ? { ...payload, hookEventName: "PostToolUse", result: "done", error: "" }
        : { ...payload, hook_event_name: "PostToolUse", tool_response: { stdout: "done" } },
    );
    return feedback(agent, result.stdout, result.stderr, result.status);
  }

  stop(agent: AgentKind, active: boolean): Feedback {
    const result = this.run(
      agent,
      "stop",
      agent === "agy"
        ? {
            cwd: this.root,
            conversationId: "corpus",
            hookEventName: "Stop",
            executionNum: Number(active),
            fullyIdle: true,
            terminationReason: "NO_TOOL_CALL",
          }
        : {
            cwd: this.root,
            session_id: "corpus",
            hook_event_name: "Stop",
            stop_hook_active: active,
          },
    );
    return feedback(agent, result.stdout, result.stderr, result.status);
  }

  private nextRecord(): Record<string, unknown> | null {
    const dir = readdirSync(this.tmp).find((name) => name.startsWith("od-harness"));
    if (!dir) return null;
    const lines = readdirSync(path.join(this.tmp, dir))
      .filter((name) => name.startsWith("decisions-"))
      .toSorted()
      .flatMap((name) =>
        readFileSync(path.join(this.tmp, dir, name), "utf8")
          .split("\n")
          .filter(Boolean),
      );
    if (lines.length === this.seen) return null;
    const record = JSON.parse(lines.at(-1) ?? "{}") as Record<string, unknown>;
    this.seen = lines.length;
    const { time: _time, agent: _agent, ...rest } = record;
    return rest;
  }
}

function answer(agent: AgentKind, stdout: string): Pick<Observation, "decision" | "text"> {
  if (!stdout.trim()) return { decision: "allow", text: "" };
  const out = JSON.parse(stdout) as Record<string, unknown>;
  if (agent === "agy") {
    const reason = typeof out["reason"] === "string" ? out["reason"] : "";
    if (out["decision"] === "deny") return { decision: "deny", text: reason };
    return reason ? { decision: "notice", text: reason } : { decision: "allow", text: "" };
  }
  const specific = (out["hookSpecificOutput"] ?? {}) as Record<string, unknown>;
  const permission = specific["permissionDecision"];
  if (permission === "deny" || permission === "ask")
    return { decision: permission, text: String(specific["permissionDecisionReason"] ?? "") };
  const context = specific["additionalContext"];
  return typeof context === "string"
    ? { decision: "notice", text: context }
    : { decision: "allow", text: "" };
}

function feedback(
  agent: AgentKind,
  stdout: string,
  stderr: string,
  exitCode: number | null,
): Feedback {
  const out = (stdout.trim() ? JSON.parse(stdout) : {}) as Record<string, unknown>;
  const specific = (out["hookSpecificOutput"] ?? {}) as Record<string, unknown>;
  const reason = typeof out["reason"] === "string" ? out["reason"] : "";
  if (out["decision"] === (agent === "agy" ? "continue" : "block"))
    return { decision: "block", text: reason, exitCode };
  const overwrite = out["overwriteResult"];
  const notice =
    typeof overwrite === "string"
      ? overwrite.replace(/^done\n\n/, "")
      : agent === "agy"
        ? stderr.trim()
        : String(specific["additionalContext"] ?? out["systemMessage"] ?? "");
  return notice
    ? { decision: "notice", text: notice, exitCode }
    : { decision: "allow", text: "", exitCode };
}
