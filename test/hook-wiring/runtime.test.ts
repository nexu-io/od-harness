import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { childEnv } from "../../src/cli/child-env.ts";
import { hookCommand } from "../../src/hook/runtime/launcher.ts";
import type { AgentKind, HookEventKind } from "../../src/hook/types.ts";

const entry = new URL("../../src/hook/runtime/index.ts", import.meta.url);
const emptyPatch =
  "*** Begin Patch\n*** Update File: src/example.ts\n@@\n-old\n+new\n*** End Patch";
const css = "export const version = 1;\n";
let sandbox: string;
let root: string;
let pkg: string;
let tmp: string;

function git(...args: string[]): void {
  execFileSync("git", args, { cwd: root, stdio: "pipe" });
}

function write(file: string, contents: string): void {
  const target = path.join(root, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, contents);
}

function hooks(config: Record<string, unknown>): void {
  write(".harness/config.json", JSON.stringify({ hooks: config }));
}

beforeEach(() => {
  sandbox = mkdtempSync(path.join(tmpdir(), "od-harness-wiring-"));
  root = path.join(sandbox, "repo");
  tmp = path.join(sandbox, "tmp");
  mkdirSync(root);
  mkdirSync(tmp);
  mkdirSync(path.join(root, ".agents"));
  pkg = path.join(root, "node_modules/@opendesignai/harness");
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
  const manifest = createRequire(import.meta.url).resolve("oxlint/package.json");
  symlinkSync(path.dirname(manifest), path.join(root, "node_modules/oxlint"), "junction");
  write("src/example.ts", css);
  write("src/AGENTS.md", "Read this before editing src files.\n");
  git("init", "-q", "-b", "main");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "user.name", "fixture");
  git("add", ".");
  git("commit", "-qm", "initial");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
});

afterEach(() => rmSync(sandbox, { recursive: true, force: true }));

function invocation(agent: AgentKind, event: HookEventKind, cwd?: string) {
  const config = hookCommand(agent, event);
  return {
    executable: config.command,
    args: "args" in config ? [...config.args] : [],
    options: {
      shell: !("args" in config),
      cwd: cwd ?? (agent === "agy" ? path.join(root, ".agents") : root),
      env: childEnv({ CLAUDE_PROJECT_DIR: root, TMPDIR: tmp, TEMP: tmp, TMP: tmp }),
    },
  };
}

function invoke(agent: AgentKind, event: HookEventKind, payload: unknown, cwd?: string) {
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

function decision(result: ReturnType<typeof invoke>): unknown {
  return (
    result.output["decision"] ??
    (result.output["hookSpecificOutput"] as { permissionDecision?: string } | undefined)
      ?.permissionDecision ??
    "allow"
  );
}

function bash(agent: AgentKind, command: string, cwd = root, id = "call-1") {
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

function edit(agent: AgentKind, file = "src/example.ts") {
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

function stop(agent: AgentKind, active = false, idle = true) {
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

describe("node hook launcher", () => {
  it.each(["cc", "codex", "agy"] as const)(
    "allows an uninstalled consumer and rejects a broken install for %s",
    (agent) => {
      rmSync(pkg, { recursive: true });
      const missing = invoke(agent, "pre-bash", "{}");
      expect(missing.status).toBe(0);
      expect(decision(missing)).toBe("allow");
      expect(JSON.stringify(missing.output)).toContain("Hooks are inactive");
      write(
        "node_modules/@opendesignai/harness/package.json",
        JSON.stringify({ exports: { "./hook": "./hook.mjs" } }),
      );
      expect(invoke(agent, "pre-bash", "{}").status).toBe(2);
      write("node_modules/@opendesignai/harness/hook.mjs", 'throw new Error("load failure");\n');
      const broken = invoke(agent, "pre-bash", "{}");
      expect(broken.status).toBe(2);
      expect(broken.stderr).toContain("hook could not load");
      expect(invoke(agent, "stop", "{}").status).toBe(0);
    },
  );

  it("keeps a linked worktree's protected-file snapshot after Claude Code changes directories", () => {
    const file = "oxlint-suppressions.json";
    write(file, "{}");
    git("add", file);
    git("commit", "-qm", "baseline");
    const linked = path.join(sandbox, "linked");
    git("worktree", "add", "-qb", "feature/restore", linked);
    const command = "node script.mjs";
    expect(decision(invoke("cc", "pre-bash", bash("cc", command, linked), linked))).toBe("allow");
    writeFileSync(path.join(linked, file), "{ }");
    const after = invoke("cc", "post-tool", bash("cc", command));
    expect(after.output["systemMessage"]).toContain(file);
    expect(decision(invoke("cc", "stop", stop("cc")))).toBe("block");
    execFileSync("git", ["-C", linked, "restore", "--", file]);
    expect(invoke("cc", "stop", stop("cc", true)).output).toEqual({});
  });

  it.each(["cc", "codex", "agy"] as const)(
    "fails closed on malformed, empty and oversized stdin for %s",
    (agent) => {
      for (const input of ["{", "", "a".repeat(1024 * 1024 + 1)]) {
        const result = invoke(agent, "pre-bash", input);
        expect(result.status).toBe(0);
        expect(decision(result)).toBe("deny");
      }
      const post = invoke(agent, "post-tool", "{");
      expect(post.status).toBe(0);
      expect(JSON.stringify(post.output) + post.stderr).toContain("hook warning");
    },
  );

  it("times out while waiting for Claude Code stdin and emits only one deny", async () => {
    const { executable, args, options } = invocation("cc", "pre-bash");
    const child = spawn(executable, args, options);
    child.stdin.write("{");
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    const status = await new Promise((resolve) => child.once("close", resolve));
    expect(status).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({
      hookSpecificOutput: {
        permissionDecision: "deny",
        permissionDecisionReason: expect.stringContaining("deadline"),
      },
    });
  });

  it("reports a mismatched install on SessionStart", () => {
    write(
      "package.json",
      JSON.stringify({ devDependencies: { "@opendesignai/harness": "2.0.0" } }),
    );
    const result = invoke("cc", "session-start", {
      cwd: root,
      session_id: "fixture-session",
      source: "startup",
    });
    expect(result.output["systemMessage"]).toContain("version differs");
  });
});

describe("repository-aware policy", () => {
  it("keeps Claude Code anchored at its project outside the checkout", () => {
    const payload = bash("cc", "echo ignored", tmp);
    expect(decision(invoke("cc", "pre-bash", payload, tmp))).toBe("allow");
    expect(
      decision(invoke("cc", "pre-bash", bash("cc", "printf x > .oxlintrc.json", tmp), tmp)),
    ).toBe("deny");
  });

  it("resolves Codex from a subdirectory and prefers the Antigravity hook directory", () => {
    const sub = path.join(root, "src");
    expect(
      decision(
        invoke("codex", "pre-bash", bash("codex", "printf x > ../.oxlintrc.json", sub), sub),
      ),
    ).toBe("deny");
    const other = path.join(sandbox, "other");
    mkdirSync(other);
    execFileSync("git", ["init", "-q", other]);
    const notice = invoke("agy", "pre-bash", bash("agy", "echo ok", other));
    expect(notice.output["reason"]).toContain("different roots");
  });

  it("enforces edits and shell writes through real paths", () => {
    write("oxlint-suppressions.json", "{}");
    symlinkSync("oxlint-suppressions.json", path.join(root, "alternate.json"));
    const cc = { ...edit("cc", "alternate.json"), hook_event_name: "PreToolUse" };
    expect(decision(invoke("cc", "pre-edit", cc))).toBe("deny");
    expect(decision(invoke("agy", "pre-bash", bash("agy", "printf x > alternate.json")))).toBe(
      "deny",
    );
  });

  it("reads both configs from Claude Code linked worktrees", () => {
    hooks({ denyFiles: ["project.json"] });
    const linked = path.join(sandbox, "linked");
    git("worktree", "add", "-qb", "feature/wiring", linked);
    mkdirSync(path.join(linked, ".harness"));
    writeFileSync(
      path.join(linked, ".harness/config.json"),
      '{"hooks":{"denyFiles":["linked.json"]}}',
    );
    for (const file of ["project.json", "linked.json"]) {
      const payload = { ...edit("cc", file), cwd: linked, hook_event_name: "PreToolUse" };
      expect(decision(invoke("cc", "pre-edit", payload, linked))).toBe("deny");
    }
    const mainFile = { ...edit("cc", path.join(root, "project.json")), cwd: linked };
    expect(decision(invoke("cc", "pre-edit", mainFile, linked))).toBe("deny");
    expect(
      invoke("cc", "pre-bash", bash("cc", "echo ready", linked), linked).output["systemMessage"],
    ).toContain("linked worktree");
  });

  it("reads current and configured Git push destinations without contacting a remote", () => {
    git("config", "remote.origin.url", "file:///nonexistent");
    expect(decision(invoke("codex", "pre-bash", bash("codex", "git push")))).toBe("deny");
    git("checkout", "-qb", "feature/wiring");
    git("config", "push.default", "current");
    expect(decision(invoke("codex", "pre-bash", bash("codex", "git -C src push origin")))).toBe(
      "allow",
    );
    git("config", "remote.alt.push", "HEAD:refs/heads/main");
    expect(decision(invoke("agy", "pre-bash", bash("agy", "git push --repo alt")))).toBe("deny");
    git("config", "branch.feature/wiring.pushRemote", "alt");
    expect(decision(invoke("agy", "pre-bash", bash("agy", "git push")))).toBe("deny");
  });

  it("fails closed when git or configuration is unavailable", () => {
    write(".harness/config.json", "{");
    expect(decision(invoke("cc", "pre-edit", edit("cc")))).toBe("deny");
    const { args, options } = invocation("cc", "pre-edit");
    const result = spawnSync(process.execPath, args, {
      ...options,
      env: { ...options.env, PATH: tmp },
      input: JSON.stringify(edit("cc")),
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Git is unavailable");
    expect(result.stdout).toContain('"permissionDecision":"deny"');
  });
});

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
