import { execFileSync, spawnSync } from "node:child_process";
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
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { childEnv } from "../../src/cli/child-env.ts";
import { DEFAULT_WATCH_FILES, readHarnessHooks } from "../../src/cli/config.ts";
import { hookCommand } from "../../src/hook/runtime/launcher.ts";
import { ALL_AGENTS, type AgentKind, type HookEventKind } from "../../src/hook/types.ts";

const entry = new URL("../../src/hook/runtime/index.ts", import.meta.url);
let sandbox: string;
let root: string;
let tmp: string;

function write(file: string, contents: string): void {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), contents);
}

function git(...args: string[]): void {
  execFileSync("git", args, { cwd: root, stdio: "pipe" });
}

function configure(hooks: Record<string, unknown>): void {
  write(".harness/config.json", JSON.stringify({ hooks }));
  git("add", ".");
  git("commit", "-qm", "config");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
}

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(path.join(tmpdir(), "od-harness-watched-")));
  root = path.join(sandbox, "repo");
  tmp = path.join(sandbox, "tmp");
  mkdirSync(path.join(root, ".agents"), { recursive: true });
  mkdirSync(tmp, { mode: 0o700 });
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
  const oxlint = createRequire(import.meta.url).resolve("oxlint/package.json");
  symlinkSync(path.dirname(oxlint), path.join(root, "node_modules/oxlint"), "junction");
  write(".gitignore", "node_modules/\n");
  write(
    "package.json",
    JSON.stringify({ name: "fixture", devDependencies: { "@opendesignai/harness": "1.0.0" } }),
  );
  write("src/a.ts", "export const a = 1;\n");
  write("src/a.test.ts", "export const t = 1;\n");
  git("init", "-q", "-b", "main");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "user.name", "fixture");
  git("add", ".");
  git("commit", "-qm", "initial");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
});

afterEach(() => rmSync(sandbox, { recursive: true, force: true }));

function invoke(agent: AgentKind, event: HookEventKind, payload: Record<string, unknown>) {
  const config = hookCommand(agent, event);
  const result = spawnSync(config.command, "args" in config ? [...config.args] : [], {
    shell: !("args" in config),
    cwd: agent === "agy" ? path.join(root, ".agents") : root,
    env: childEnv({
      CLAUDE_PROJECT_DIR: root,
      OD_HARNESS_BASE: "",
      TMPDIR: tmp,
      TEMP: tmp,
      TMP: tmp,
    }),
    input: JSON.stringify(payload),
    encoding: "utf8",
    timeout: 15_000,
  });
  const output = (result.stdout.trim() ? JSON.parse(result.stdout) : {}) as Record<string, unknown>;
  return { output, stderr: result.stderr, status: result.status };
}

/** An edit tool call that already happened, reported to post-tool. */
function edited(agent: AgentKind, file: string) {
  const absolute = path.join(root, file);
  return invoke(
    agent,
    "post-tool",
    agent === "agy"
      ? {
          cwd: root,
          conversationId: "s",
          hookEventName: "PostToolUse",
          result: "ok",
          error: "",
          toolCall: {
            id: "1",
            name: "edit_file",
            args: { Path: absolute, Target: "1", Replacement: "2" },
          },
        }
      : {
          cwd: root,
          session_id: "s",
          hook_event_name: "PostToolUse",
          tool_use_id: "1",
          tool_name: agent === "codex" ? "apply_patch" : "Edit",
          tool_input:
            agent === "codex"
              ? { command: `*** Begin Patch\n*** Update File: ${file}\n@@\n-1\n+2\n*** End Patch` }
              : { file_path: absolute, old_string: "1", new_string: "2" },
        },
  );
}

/** What Stop answered: its decision and the notice shown to the user. */
function stop(agent: AgentKind, active = false): { decision: string; notice: string } {
  const { output, stderr } = invoke(
    agent,
    "stop",
    agent === "agy"
      ? {
          cwd: root,
          conversationId: "s",
          hookEventName: "Stop",
          executionNum: Number(active),
          fullyIdle: true,
          terminationReason: "NO_TOOL_CALL",
        }
      : { cwd: root, session_id: "s", hook_event_name: "Stop", stop_hook_active: active },
  );
  const decision = String(output["decision"] ?? "allow");
  const notice = agent === "agy" ? stderr : String(output["systemMessage"] ?? "");
  return { decision: decision === "continue" ? "block" : decision, notice };
}

function logRows(): Record<string, unknown>[] {
  const dir = readdirSync(tmp).find((name) => name.startsWith("od-harness"));
  if (!dir) return [];
  return readdirSync(path.join(tmp, dir))
    .filter((name) => name.startsWith("decisions-"))
    .flatMap((name) =>
      readFileSync(path.join(tmp, dir, name), "utf8")
        .trim()
        .split("\n"),
    )
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

it.each(ALL_AGENTS)("prompts once per known issue across edit and Stop on %s", (agent) => {
  configure({ history: true });
  const file = "src/a.test.ts";
  write(
    ".harness/known-issues.json",
    JSON.stringify([
      {
        file,
        fingerprint: "a".repeat(24),
        kind: "flaky",
        owner: "team",
        issue: "https://github.com/example/repo/issues/1",
        expires: "2099-01-01",
      },
    ]),
  );
  write(file, "export const t = 2;\n");
  expect(JSON.stringify(edited(agent, file))).toContain("Wait for readiness");
  expect(JSON.stringify(edited(agent, file))).not.toContain("Wait for readiness");
  expect(stop(agent).notice).not.toContain("Wait for readiness");
});

it("uses Stop for changes outside the edit target and deduplicates the next edit", () => {
  configure({ history: true });
  const file = "src/a.test.ts";
  write(
    ".harness/known-issues.json",
    JSON.stringify([
      {
        file,
        fingerprint: "b".repeat(24),
        kind: "test",
        owner: "team",
        issue: "https://github.com/example/repo/issues/2",
        expires: "2099-01-01",
      },
    ]),
  );
  write(file, "export const t = 3;\n");
  edited("cc", "src/a.ts");
  expect(stop("cc").notice).toContain("Check fixture setup");
  expect(JSON.stringify(edited("cc", file))).not.toContain("Check fixture setup");
});

describe("watched files advisory", () => {
  it.each(ALL_AGENTS)(
    "notes changed tests once per set of files on %s and never blocks",
    (agent) => {
      configure({ watchFiles: true });
      write("src/a.test.ts", "export const t = 2;\n");
      edited(agent, "src/a.test.ts");
      const first = stop(agent);
      expect(first.decision).toBe("allow");
      expect(first.notice).toContain("od-harness advisory: this change edits tests");
      expect(first.notice).toContain("- src/a.test.ts");
      expect(first.notice).toContain("does not block");
      expect(stop(agent).notice).not.toContain("advisory");

      write("src/b.spec.ts", "export const s = 1;\n");
      edited(agent, "src/b.spec.ts");
      const second = stop(agent);
      expect(second.notice).toContain("- src/a.test.ts\n- src/b.spec.ts");
      expect(logRows().filter((row) => row["ruleId"] === "watched-files")).toEqual([
        expect.objectContaining({ agent, event: "stop", decision: "allow-with-notice" }),
        expect.objectContaining({ agent, event: "stop", decision: "allow-with-notice" }),
      ]);
    },
  );

  it("stays silent when not configured or when only other files changed", () => {
    configure({});
    write("src/a.test.ts", "export const t = 2;\n");
    edited("cc", "src/a.test.ts");
    expect(stop("cc")).toEqual({ decision: "allow", notice: "" });

    configure({ watchFiles: ["fixtures/**"] });
    write("src/a.ts", "export const a = 2;\n");
    edited("cc", "src/a.ts");
    expect(stop("cc").notice).not.toContain("advisory");
  });

  it("leaves a failing Stop check in charge and reports the files once it allows", () => {
    configure({
      watchFiles: true,
      stopCommand: [process.execPath, "-e", "process.exit(1)"],
    });
    write("src/a.test.ts", "export const t = 2;\n");
    edited("codex", "src/a.test.ts");
    const blocked = stop("codex");
    expect(blocked.decision).toBe("block");
    const allowed = stop("codex", true);
    expect(allowed.decision).toBe("allow");
    expect(allowed.notice).toContain("The od-harness Stop check failed");
    expect(allowed.notice).toContain("- src/a.test.ts");
    const dir = readdirSync(tmp).find((name) => name.startsWith("od-harness")) ?? "";
    const checks = readdirSync(path.join(tmp, dir))
      .filter((name) => /^codex-[0-9a-f]{64}\.json$/.test(name))
      .map(
        (name) =>
          JSON.parse(readFileSync(path.join(tmp, dir, name), "utf8")) as {
            repositories: Record<string, { stopChecks?: number }>;
          },
      )
      .map((state) => state.repositories[realpathSync.native(root)]?.stopChecks);
    expect(checks).toEqual([1]);
  });

  it("counts notices apart from tool decisions in hooks report", () => {
    configure({ watchFiles: true });
    write("src/a.test.ts", "export const t = 2;\n");
    edited("cc", "src/a.test.ts");
    stop("cc");
    const result = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("../../src/cli/index.ts", import.meta.url)),
        "hooks",
        "report",
        "--format",
        "json",
      ],
      { cwd: root, env: childEnv({ TMPDIR: tmp, TEMP: tmp, TMP: tmp }), encoding: "utf8" },
    );
    expect(JSON.parse(result.stdout)).toMatchObject({ total: 0, watchedFiles: 1, topRules: [] });
  });
});

describe("hooks.watchFiles", () => {
  it.each([
    [true, DEFAULT_WATCH_FILES],
    [false, undefined],
    [["e2e/**"], ["e2e/**"]],
  ])("reads %j", (value, expected) => {
    write(".harness/config.json", JSON.stringify({ hooks: { watchFiles: value } }));
    expect(readHarnessHooks(root).watchFiles).toEqual(expected);
  });

  it.each([
    { value: "yes", error: "must be a boolean" },
    { value: [""], error: "non-empty strings" },
    { value: [1], error: "non-empty strings" },
    { value: {}, error: "must be a boolean" },
    { value: ["src/{a,b}.ts"], error: "support only" },
    { value: ["[ab].ts"], error: "support only" },
    { value: ["!src/**"], error: "support only" },
  ])("rejects $value", ({ value, error }) => {
    write(".harness/config.json", JSON.stringify({ hooks: { watchFiles: value } }));
    expect(() => readHarnessHooks(root)).toThrow(error);
  });
});
