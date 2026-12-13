import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { childEnv } from "../../src/cli/child-env.ts";
import { readHarnessHooks } from "../../src/cli/config.ts";
import { normalizeHookPayload } from "../../src/hook/adapters/normalize.ts";
import { hookDeadlineMs } from "../../src/hook/define.ts";
import { HookIO } from "../../src/hook/runtime/io.ts";
import { hookCommand } from "../../src/hook/runtime/launcher.ts";
import { stop as runStop } from "../../src/hook/runtime/session.ts";
import { hasUnverifiedStop } from "../../src/hook/runtime/state.ts";
import type { AgentKind, HookEventKind } from "../../src/hook/types.ts";
import { VERSION } from "../../src/plugin/version.ts";

const entry = new URL("../../src/hook/runtime/index.ts", import.meta.url);
const cliEntry = new URL("../../src/cli/index.ts", import.meta.url);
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
  it.each(["cc", "codex", "agy"] as const)("denies the E18 script bodies for %s", (agent) => {
    write(
      "package.json",
      JSON.stringify({ scripts: { ship: "git push origin main", hide: "oxlint --suppress-all" } }),
    );
    for (const command of ["npm run ship", "pnpm run hide"]) {
      const result = invoke(agent, "pre-bash", bash(agent, command));
      expect(result.status).toBe(0);
      expect(decision(result)).toBe("deny");
    }
  });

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
      // Antigravity lets a non-zero exit through; only an explicit decision blocks there.
      const blocked = (result: ReturnType<typeof invoke>) =>
        agent === "agy"
          ? result.status === 0 && decision(result) === "deny"
          : result.status === 2 && decision(result) === "allow";
      expect(blocked(invoke(agent, "pre-bash", "{}"))).toBe(true);
      write("node_modules/@opendesignai/harness/hook.mjs", 'throw new Error("load failure");\n');
      const broken = invoke(agent, "pre-bash", "{}");
      expect(blocked(broken)).toBe(true);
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

  it.each([["od-harness"], ["pnpm exec od-harness"]])(
    "reuses a passing %s verify receipt in Stop and runs the check after another edit",
    (command) => {
      verifyForStop(["--quick"], undefined, command.split(" "));
      const verify = standaloneVerify("--quick");
      expect(verify.status, verify.stderr).toBe(0);
      const checks = path.join(root, "node_modules/checks");
      expect(readFileSync(checks, "utf8")).toBe("checked\n");

      const reused = invoke("cc", "stop", stop("cc"));
      expect(reused.status).toBe(0);
      expect(decision(reused)).toBe("allow");
      expect(reused.output["systemMessage"]).toContain("Reused the od-harness verify receipt");
      expect(readFileSync(checks, "utf8")).toBe("checked\n");

      write("src/example.ts", "export const version = 3;\n");
      invoke("cc", "post-tool", edit("cc"));
      expect(invoke("cc", "stop", stop("cc")).output).toEqual({});
      expect(readFileSync(checks, "utf8")).toBe("checked\nchecked\n");
    },
  );

  it("does not write a worktree receipt when verify runs from a subdirectory", () => {
    verifyForStop(["--quick"]);
    write("src/.harness/config.json", '{"verify":{"lint":false,"size":false,"ratchet":false}}');
    const verify = verifyIn(path.join(root, "src"), "--quick", "--skip=lint-scope", "--json");
    expect(verify.status, verify.stderr).toBe(0);
    expect(existsSync(receiptPath())).toBe(false);
  });

  it("isolates verify receipts in a linked worktree and reuses its receipt in Claude Code Stop", () => {
    verifyForStop(["--quick"]);
    git("add", ".harness/config.json");
    git("commit", "-qm", "verify config");
    const linked = path.join(sandbox, "linked");
    git("worktree", "add", "-qb", "linked", linked);
    mkdirSync(path.join(linked, "node_modules"));
    symlinkSync(
      path.join(root, "node_modules/oxlint"),
      path.join(linked, "node_modules/oxlint"),
      "junction",
    );
    writeFileSync(path.join(linked, "src/example.ts"), "export const version = 2;\n");

    const verify = verifyIn(linked, "--quick");
    expect(verify.status, verify.stderr).toBe(0);
    const linkedReceipt = readFileSync(receiptPath(linked), "utf8");
    expect(existsSync(receiptPath())).toBe(false);
    const mainStop = invoke("cc", "stop", stop("cc"));
    expect(mainStop).toEqual({ status: 0, stderr: "", output: {} });
    expect(readFileSync(path.join(root, "node_modules/checks"), "utf8")).toBe("checked\n");
    expect(JSON.parse(readFileSync(receiptPath(), "utf8")).fingerprint).toBe(
      JSON.parse(linkedReceipt).fingerprint,
    );

    invoke("cc", "post-tool", { ...edit("cc"), cwd: linked });
    const linkedStop = invoke("cc", "stop", stop("cc"));
    expect(linkedStop).toEqual({
      status: 0,
      stderr: "",
      output: { systemMessage: "Reused the od-harness verify receipt for this worktree." },
    });
    expect(readFileSync(path.join(linked, "node_modules/checks"), "utf8")).toBe("checked\n");
    expect(readFileSync(receiptPath(linked), "utf8")).toBe(linkedReceipt);
  });

  it("clears the unverified marker and restores the block budget after reusing a receipt", () => {
    verifyForStop(["--quick"]);
    git("update-ref", "-d", "refs/remotes/origin/main");
    for (const active of [false, true]) {
      expect(decision(invoke("cc", "stop", stop("cc", active)))).toBe("block");
    }
    expect(invoke("cc", "stop", stop("cc", true)).output["systemMessage"]).toContain(
      "NOT VERIFIED:",
    );

    git("update-ref", "refs/remotes/origin/main", "HEAD");
    const verify = standaloneVerify("--quick");
    expect(verify.status, verify.stderr).toBe(0);
    expect(verify.stderr).toContain("NOT VERIFIED:");
    expect(invoke("cc", "stop", stop("cc", true)).output["systemMessage"]).toBe(
      "Reused the od-harness verify receipt for this worktree.",
    );
    expect(readFileSync(path.join(root, "node_modules/checks"), "utf8")).toBe("checked\n");
    expect(standaloneVerify("--quick").stderr).toBe("");

    git("update-ref", "-d", "refs/remotes/origin/main");
    write("src/example.ts", "export const version = 3;\n");
    invoke("cc", "post-tool", edit("cc"));
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(decision(invoke("cc", "stop", stop("cc", true)))).toBe("block");
    }
    expect(invoke("cc", "stop", stop("cc", true)).output["systemMessage"]).toContain(
      "NOT VERIFIED:",
    );
  });

  it.each([
    {
      agent: "agy",
      stderr: "Reused the od-harness verify receipt for this worktree.\n",
      output: {},
    },
    {
      agent: "codex",
      stderr: "",
      output: { systemMessage: "Reused the od-harness verify receipt for this worktree." },
    },
  ] as const)("renders the receipt reuse notice for $agent", ({ agent, stderr, output }) => {
    verifyForStop(["--quick"]);
    invoke(agent, "post-tool", edit(agent));
    const verify = standaloneVerify("--quick");
    expect(verify.status, verify.stderr).toBe(0);
    expect(invoke(agent, "stop", stop(agent))).toEqual({ status: 0, stderr, output });
    expect(readFileSync(path.join(root, "node_modules/checks"), "utf8")).toBe("checked\n");
  });

  it.skipIf(process.platform === "win32").each([
    ["reuses", ["claude"], "Reused the od-harness verify receipt for this worktree.", "checked\n"],
    ["ignores", undefined, undefined, "checked\nchecked\n"],
  ] as const)(
    "%s a receipt from Claude Code's sandbox with hooks.sandbox %j",
    (_verb, sandboxAgents, message, checks) => {
      verifyForStop(
        ["--quick"],
        undefined,
        undefined,
        sandboxAgents ? { sandbox: sandboxAgents } : {},
      );
      writeFileSync(path.join(root, "src/example.ts"), "export const version = 2;\n");
      // Claude Code gives sandboxed commands TMPDIR=$CLAUDE_CODE_TMPDIR; its hooks keep the host's.
      const sandboxTmp = path.join(sandbox, "claude-tmp");
      mkdirSync(sandboxTmp, { mode: 0o700 });
      const { options } = invocation("cc", "stop");
      const verify = spawnSync(process.execPath, [fileURLToPath(cliEntry), "verify", "--quick"], {
        ...options,
        env: { ...options.env, TMPDIR: sandboxTmp },
        encoding: "utf8",
      });
      expect(verify.status, verify.stderr).toBe(0);
      expect(existsSync(receiptPath())).toBe(false);
      const stopRun = spawnSync(
        invocation("cc", "stop").executable,
        invocation("cc", "stop").args,
        {
          ...options,
          env: { ...options.env, CLAUDE_CODE_TMPDIR: sandboxTmp },
          input: JSON.stringify(stop("cc")),
          encoding: "utf8",
        },
      );
      expect(stopRun.status, stopRun.stderr).toBe(0);
      if (message) expect(JSON.parse(stopRun.stdout)["systemMessage"]).toBe(message);
      // Without the preset Stop runs the configured check itself.
      expect(readFileSync(path.join(root, "node_modules/checks"), "utf8")).toBe(checks);
    },
  );

  it("reuses a receipt written by the pnpm verify package script", () => {
    const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
    write(
      "package.json",
      JSON.stringify({ ...manifest, scripts: { verify: "od-harness verify --quick" } }),
    );
    verifyForStop([], undefined, ["pnpm"]);
    const verify = spawnSync("pnpm", ["run", "verify"], {
      ...invocation("cc", "stop").options,
      shell: process.platform === "win32",
      encoding: "utf8",
    });
    expect(verify.status, verify.stderr).toBe(0);
    expect(invoke("cc", "stop", stop("cc")).output["systemMessage"]).toBe(
      "Reused the od-harness verify receipt for this worktree.",
    );
    expect(readFileSync(path.join(root, "node_modules/checks"), "utf8")).toBe("checked\n");
  });

  it.each([
    { mode: "quick", args: ["--quick", "--skip", "lint-scope"], skipped: ["lint-scope"] },
    { mode: "default", args: ["--no-slot"], skipped: [] },
  ])("writes $mode receipts for the resolved worktree base", ({ mode, args, skipped }) => {
    verifyForStop(["--quick"]);
    const { status, stderr, stdout } = standaloneVerify(...args, "--json");
    expect(status, stderr).toBe(0);
    expect(JSON.parse(readFileSync(receiptPath(), "utf8"))).toEqual({
      schema: 1,
      mode,
      skipped,
      base: JSON.parse(stdout).base,
      version: VERSION,
      exitCode: 0,
      fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      completedAt: expect.any(Number),
    });
  });

  it("leaves receipts untouched in CI mode and executes a configured CI Stop", () => {
    verifyForStop(["--ci", "--base", "HEAD"]);
    expect(standaloneVerify("--ci", "--base", "HEAD", "--no-slot").status).toBe(0);
    expect(existsSync(receiptPath())).toBe(false);
    expect(standaloneVerify("--quick").status).toBe(0);
    const original = readFileSync(receiptPath(), "utf8");
    expect(invoke("cc", "stop", stop("cc")).output).toEqual({});
    expect(readFileSync(receiptPath(), "utf8")).toBe(original);
    expect(readFileSync(path.join(root, "node_modules/checks"), "utf8")).toBe(
      "checked\n".repeat(3),
    );
  });

  it.each([
    { reason: "a different fingerprint", fields: { fingerprint: "0".repeat(64) } },
    { reason: "a different base", fields: { base: "0".repeat(40) } },
    { reason: "a different harness version", fields: { version: "old" } },
    { reason: "a nonzero status", fields: { exitCode: 1 } },
    { reason: "a weaker mode", fields: { mode: "quick" } },
    { reason: "a skipped check", fields: { skipped: ["lint-scope"] } },
    { reason: "a malformed receipt", fields: null },
    { reason: "a missing receipt", fields: undefined },
  ])("runs Stop with $reason", ({ fields }) => {
    verifyForStop(["--no-slot"]);
    expect(standaloneVerify("--no-slot").status).toBe(0);
    const file = receiptPath();
    const receipt = JSON.parse(readFileSync(file, "utf8"));
    if (fields === undefined) rmSync(file);
    else
      writeFileSync(
        file,
        fields === null ? "{ bad JSON" : JSON.stringify({ ...receipt, ...fields }),
      );
    expect(invoke("cc", "stop", stop("cc")).output).toEqual({});
    expect(readFileSync(path.join(root, "node_modules/checks"), "utf8")).toBe(
      "checked\n".repeat(2),
    );
  });

  it("reuses a default receipt for quick Stop with an explicit base and the same skip", () => {
    git("commit", "--allow-empty", "-qm", "advance HEAD");
    verifyForStop(["--quick", "--base=HEAD", "--skip=lint-scope"]);
    const verify = standaloneVerify("--base", "HEAD", "--skip", "lint-scope", "--no-slot");
    expect(verify.status, verify.stderr).toBe(0);
    expect(invoke("cc", "stop", stop("cc")).output["systemMessage"]).toContain(
      "Reused the od-harness verify receipt",
    );
    expect(readFileSync(path.join(root, "node_modules/checks"), "utf8")).toBe("checked\n");
  });

  it("runs Stop when the resolved base advances without changing the diff", () => {
    git("commit", "--allow-empty", "-qm", "advance HEAD");
    verifyForStop(["--quick"]);
    expect(standaloneVerify("--quick").status).toBe(0);
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    expect(invoke("cc", "stop", stop("cc")).output).toEqual({});
    expect(readFileSync(path.join(root, "node_modules/checks"), "utf8")).toBe(
      "checked\n".repeat(2),
    );
  });

  it("records failures and does not publish a receipt if a check changes the worktree", () => {
    verifyForStop(["--quick"], "exit 1");
    expect(standaloneVerify("--quick").status).toBe(1);
    const file = receiptPath();
    const failure = readFileSync(file, "utf8");
    expect(JSON.parse(failure)).toMatchObject({ mode: "quick", exitCode: 1 });

    verifyForStop(["--quick"], "printf '\\n' >> src/example.ts");
    expect(standaloneVerify("--quick").status).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(failure);
  });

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

describe("wiring review regressions", () => {
  it("E08 permits ordinary branch tracking updates without a notice or a Stop block", () => {
    const remote = path.join(sandbox, "origin.git");
    git("init", "-q", "--bare", remote);
    git("remote", "add", "origin", remote);
    git("config", "branch.autoSetupMerge", "true");
    git("update-ref", "refs/remotes/origin/other", "HEAD");
    const commands = [
      ["switch", "-c", "feat/switch", "origin/main"],
      ["checkout", "-b", "feat/checkout", "origin/main"],
      ["branch", "--set-upstream-to=origin/other"],
      ["push", "-u", "origin", "feat/checkout"],
    ];
    for (const args of commands) {
      const payload = bash("cc", ["git", ...args].join(" "));
      expect(decision(invoke("cc", "pre-bash", payload))).toBe("allow");
      git(...args);
      expect(invoke("cc", "post-tool", payload)).toEqual({ status: 0, stderr: "", output: {} });
      expect(invoke("cc", "stop", stop("cc"))).toEqual({ status: 0, stderr: "", output: {} });
    }
  });

  it.each([
    "core.hooksPath",
    "alias.publish",
    "core.askPass",
    "sequence.editor",
    "core.excludesFile",
    "branch.main.pushRemote",
  ])("E08 reports Git config changes to %s and blocks Stop", (key) => {
    const payload = bash("cc", "node script.mjs");
    expect(decision(invoke("cc", "pre-bash", payload))).toBe("allow");
    git("config", "--local", key, "changed");
    expect
      .soft(invoke("cc", "post-tool", payload).output["systemMessage"])
      .toContain(".git/config");
    expect.soft(decision(invoke("cc", "stop", stop("cc")))).toBe("block");
    git("config", "--local", "--unset", key);
    expect(invoke("cc", "stop", stop("cc", true)).output).toEqual({});
  });

  it("R5 warns and blocks Stop for a malformed worktree Git config while allowing the next shell call", () => {
    const file = ".git/config.worktree";
    const payload = bash("cc", "node script.mjs");
    expect(decision(invoke("cc", "pre-bash", payload))).toBe("allow");
    write(file, "[broken-section\n\tfoo = bar\n");
    const after = invoke("cc", "post-tool", payload);
    expect
      .soft(after.output, after.stderr)
      .toMatchObject({ systemMessage: expect.stringContaining(file) });
    expect.soft(decision(invoke("cc", "stop", stop("cc")))).toBe("block");
    expect(invoke("cc", "pre-bash", bash("cc", "ls", root, "call-2"))).toEqual({
      status: 0,
      stderr: "",
      output: {},
    });
  });

  it.each(["cc", "codex", "agy"] as const)("E14 configures the hook timeouts for %s", (agent) => {
    const preTimeout = agent === "cc" ? 5 : 10;
    const preDeadline = agent === "cc" ? 4_000 : 8_000;
    expect(hookCommand(agent, "pre-bash").timeout).toBe(preTimeout);
    expect(hookCommand(agent, "pre-edit").timeout).toBe(preTimeout);
    expect(hookDeadlineMs(agent, "pre-bash")).toBe(preDeadline);
    expect(hookDeadlineMs(agent, "pre-edit")).toBe(preDeadline);
    expect(hookCommand(agent, "stop").timeout).toBe(180);
    expect(hookDeadlineMs(agent, "stop")).toBe(170_000);
  });

  it.each(["cc", "agy"] as const)(
    "E14 blocks Stop for %s after a 4.5 second check fails",
    (agent) => {
      dirtyForStop(
        "setTimeout(() => { console.error('slow finding'); process.exitCode = 1 }, 4500)",
        agent,
      );
      const result = invoke(agent, "stop", stop(agent));
      expect(decision(result)).toBe(agent === "agy" ? "continue" : "block");
      expect(result.output["reason"]).toContain("slow finding");
    },
    10_000,
  );

  it("E16 allows pre-bash while Stop runs and after the Stop hook is killed", async () => {
    dirtyForStop("require('node:fs').writeFileSync('running', ''); setTimeout(() => {}, 2500)");
    const { executable, args, options } = invocation("cc", "stop");
    const child = spawn(executable, args, options);
    const closed = new Promise((resolve) => child.once("exit", resolve));
    try {
      child.stdin.end(JSON.stringify(stop("cc")));
      // Starting the hook and its check takes over a second on a busy CI runner; the default poll
      // timeout is one second. The rest of the test takes up to 4 seconds on CI, hence 15 in all.
      await expect
        .poll(() => existsSync(path.join(root, "running")), { timeout: 7_000 })
        .toBe(true);
      const started = performance.now();
      expect(decision(invoke("cc", "pre-bash", bash("cc", "ls")))).toBe("allow");
      expect(performance.now() - started).toBeLessThan(1200);
    } finally {
      child.kill("SIGKILL");
      await closed;
    }
    expect(decision(invoke("cc", "pre-bash", bash("cc", "pwd")))).toBe("allow");
  }, 15_000);

  it("E16 recovers immediately from a lock left by a dead process", () => {
    const owner = spawnSync(process.execPath, ["-e", ""]);
    expect(owner.status).toBe(0);
    const key = createHash("sha256").update("fixture-session").digest("hex");
    const state = path.join(tmp, process.getuid ? `od-harness-${process.getuid()}` : "od-harness");
    mkdirSync(state, { mode: 0o700 });
    const lock = path.join(state, `cc-${key}.json.lock`);
    writeFileSync(lock, String(owner.pid));
    expect(decision(invoke("cc", "pre-bash", bash("cc", "ls")))).toBe("allow");
    expect(existsSync(lock)).toBe(false);
  }, 10_000);

  it("E15 blocks on large stdout and stderr and keeps the tail", () => {
    dirtyForStop(
      "process.stdout.write('old finding\\n' + 'x'.repeat(800_000)); process.stderr.write('tail finding'); process.exitCode = 1",
    );
    const result = invoke("cc", "stop", stop("cc"));
    expect(decision(result)).toBe("block");
    expect(result.output["reason"]).toContain("tail finding");
    expect(result.output["reason"]).not.toContain("old finding");
  });

  it("E11 reminds Antigravity about each matching ancestor once and skips repository root", () => {
    write("AGENTS.md", "root");
    write("studio/AGENTS.md", "studio");
    write("studio/src/AGENTS.md", "src");
    const first = invoke("agy", "post-tool", edit("agy", "studio/src/deep/x.ts"));
    expect(first.output["overwriteResult"]).toContain("Read studio/AGENTS.md");
    expect(first.output["overwriteResult"]).toContain("Read studio/src/AGENTS.md");
    expect(invoke("agy", "post-tool", edit("agy", "studio/src/deep/y.ts")).output).toEqual({});
    expect(invoke("agy", "post-tool", edit("agy", "root.ts")).output).toEqual({});
  });

  it("E12 lints a file with the root configuration despite a nested configuration", () => {
    write("src/.oxlintrc.json", '{"rules":{"no-console":"off"}}');
    write("src/example.ts", "console.log(1);");
    expect(JSON.stringify(invoke("cc", "post-tool", edit("cc")).output)).toContain("no-console");
  });

  it.each(["cc", "codex", "agy"] as const)(
    "E05 treats matching pushes as unresolved for %s",
    (agent) => {
      git("switch", "-qc", "feat/wiring");
      git("config", "push.default", "matching");
      const result = invoke(agent, "pre-bash", bash(agent, "git push"));
      expect(decision(result)).toBe(agent === "cc" ? "ask" : "allow");
      expect(JSON.stringify(result.output)).toContain("could not be resolved statically");
    },
  );

  it("E06 checks only missing reachable annotated release tags for all refspec forms", () => {
    const remote = path.join(sandbox, "origin.git");
    git("clone", "-q", "--bare", ".", remote);
    git("remote", "add", "origin", remote);
    git("switch", "-qc", "feat/wiring");
    git("config", "push.default", "current");
    git("config", "push.followTags", "true");
    git("tag", "-am", "Already on remote", "v-existing");
    execFileSync("git", ["-C", remote, "tag", "v-existing"]);
    git("tag", "v-lightweight");
    git("commit", "--allow-empty", "-qm", "other history");
    git("tag", "-am", "Unreachable", "v-unreachable");
    git("reset", "--hard", "HEAD^");
    const commands = [
      "git push",
      "git push origin",
      "git push origin feat/wiring",
      "git push origin HEAD:refs/heads/feat/wiring",
    ];
    for (const command of commands) {
      expect(invoke("cc", "pre-bash", bash("cc", command)).output).toEqual({});
    }
    git("tag", "-am", "New release tag", "v-new");
    for (const command of commands) {
      const result = invoke("cc", "pre-bash", bash("cc", command));
      expect(decision(result)).toBe("deny");
      expect(JSON.stringify(result.output)).toContain("refs/tags/v-new");
    }
    expect(
      invoke("cc", "pre-bash", bash("cc", "git push --no-follow-tags origin feat/wiring")).output,
    ).toEqual({});
  });

  it("E01 allows recovery from a deleted working directory", () => {
    const deleted = path.join(root, "build");
    mkdirSync(deleted);
    rmSync(deleted, { recursive: true });
    expect(invoke("cc", "pre-bash", bash("cc", "cd .. && ls", deleted)).output).toEqual({});
  });

  it("E19 checks default and named catalog versions and skips unresolved entries", () => {
    const pkgName = "@opendesignai/harness";
    const session = { cwd: root, session_id: "fixture-session", source: "startup" };
    write("package.json", JSON.stringify({ devDependencies: { [pkgName]: "catalog:" } }));
    expect(invoke("cc", "session-start", session).output).toEqual({});
    write(
      "pnpm-workspace.yaml",
      `catalog: { '${pkgName}': '1.0.0' }\ncatalogs:\n  preview:\n    '${pkgName}': 2.0.0\n`,
    );
    expect(invoke("cc", "session-start", session).output).toEqual({});
    write("package.json", JSON.stringify({ devDependencies: { [pkgName]: "catalog:default" } }));
    expect(invoke("cc", "session-start", session).output).toEqual({});
    write("package.json", JSON.stringify({ devDependencies: { [pkgName]: "catalog:preview" } }));
    expect(invoke("cc", "session-start", session).output["systemMessage"]).toContain(
      "version differs",
    );
    write("pnpm-workspace.yaml", "catalogs: [");
    expect(invoke("cc", "session-start", session).output).toEqual({});
  });

  it("reports a missing Oxlint install with one actionable line", () => {
    rmSync(path.join(root, "node_modules/oxlint"));
    const result = invoke("cc", "post-tool", edit("cc"));
    expect(result.output["systemMessage"]).toBe(
      "Oxlint is not installed. Run npm ci or pnpm install --frozen-lockfile.",
    );
  });
});

function dirtyForStop(script: string, agent: AgentKind = "cc"): void {
  hooks({ stopCommand: [process.execPath, "-e", script] });
  write("src/example.ts", "export const version = 2;\n");
  invoke(agent, "post-tool", edit(agent));
}

function verifyForStop(
  args: string[],
  run = "echo checked >> node_modules/checks",
  command = ["od-harness"],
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

function standaloneVerify(...args: string[]) {
  return verifyIn(root, ...args);
}

function verifyIn(cwd: string, ...args: string[]) {
  return spawnSync(process.execPath, [fileURLToPath(cliEntry), "verify", ...args], {
    ...invocation("cc", "stop", cwd).options,
    encoding: "utf8",
  });
}

function receiptPath(worktree = root): string {
  const uid = process.getuid?.();
  const key = createHash("sha256").update(realpathSync.native(worktree)).digest("hex");
  return path.join(
    tmp,
    uid === undefined ? "od-harness" : `od-harness-${uid}`,
    `verify-${key}.json`,
  );
}

describe("runtime evidence", () => {
  const quick = ["--quick", "--skip", "lint-scope"];
  const capture = [...quick, "--evidence"];
  const rule = {
    id: "shell.png",
    kind: "screenshot",
    paths: ["src/**"],
    run: 'printf pixels > "$OD_HARNESS_EVIDENCE_FILE"',
  };

  function configure(overrides: Record<string, unknown> = {}, withCommand = true) {
    const stopCommand = withCommand ? ["od-harness", "verify", ...quick] : undefined;
    if (withCommand) verifyForStop(quick);
    write(
      ".harness/config.json",
      JSON.stringify({
        hooks: { stopCommand },
        verify: { lint: false, size: false, ratchet: false, evidence: [{ ...rule, ...overrides }] },
      }),
    );
    write("src/example.ts", "export const version = 2;\n");
  }

  function evidenceFile() {
    const key = createHash("sha256")
      .update(JSON.stringify([realpathSync.native(root), rule.id]))
      .digest("hex");
    return path.join(path.dirname(receiptPath()), `evidence-${key}.json`);
  }

  it.each(["cc", "codex", "agy"] as const)(
    "requires a matching artifact before %s finishes",
    (agent) => {
      configure();
      invoke(agent, "post-tool", edit(agent));
      if (agent === "agy")
        expect(decision(invoke(agent, "stop", stop(agent, false, false)))).toBe("allow");
      const first = invoke(agent, "stop", stop(agent));
      expect(decision(first)).toBe(agent === "agy" ? "continue" : "block");
      expect(first.output["reason"]).toContain("screenshot (shell.png)");
      expect(first.output["reason"]).toContain("verify --quick --evidence");
      expect(existsSync(evidenceFile())).toBe(false);
      const run = standaloneVerify(...capture);
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toContain("Attach screenshot");
      const next = invoke(agent, "stop", stop(agent, true));
      expect(decision(next)).toBe("allow");
      expect(JSON.stringify(next.output) + next.stderr).not.toContain("NOT VERIFIED");
    },
  );

  it.each(["expired", "future", "fingerprint", "changed artifact", "corrupt", "wrong rule"])(
    "rejects %s evidence despite a reusable verification receipt",
    (problem) => {
      configure();
      expect(standaloneVerify(...capture).status).toBe(0);
      const file = evidenceFile();
      const receipt = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      if (problem === "expired") receipt["completedAt"] = Date.now() - 3600_000;
      if (problem === "future") receipt["completedAt"] = Date.now() + 3600_000;
      if (problem === "fingerprint") receipt["fingerprint"] = "unrelated";
      if (problem === "wrong rule") receipt["ruleHash"] = "different";
      if (problem === "changed artifact")
        writeFileSync(file.replace(/\.json$/, "-shell.png"), "new");
      writeFileSync(file, problem === "corrupt" ? "{" : JSON.stringify(receipt));
      const result = invoke("cc", "stop", stop("cc"));
      expect(decision(result)).toBe("block");
      expect(result.output["reason"]).toContain("shell.png");
    },
  );

  it.skipIf(process.platform === "win32").each(["corrupt", "future"])(
    "uses valid sandbox evidence despite a %s host record",
    (problem) => {
      configure();
      const file = path.join(root, ".harness/config.json");
      const config = JSON.parse(readFileSync(file, "utf8"));
      config.hooks.sandbox = ["claude"];
      writeFileSync(file, JSON.stringify(config));
      expect(standaloneVerify(...capture).status).toBe(0);
      const host = evidenceFile();
      const record = JSON.parse(readFileSync(host, "utf8"));
      record.completedAt += 3600_000;
      writeFileSync(host, problem === "corrupt" ? "{" : JSON.stringify(record));
      const temp = path.join(sandbox, "claude-tmp");
      mkdirSync(temp, { mode: 0o700 });
      vi.stubEnv("CLAUDE_CODE_TMPDIR", temp);
      try {
        const { options } = invocation("cc", "stop");
        const run = spawnSync(process.execPath, [fileURLToPath(cliEntry), "verify", ...capture], {
          ...options,
          env: { ...options.env, TMPDIR: temp },
          encoding: "utf8",
        });
        expect(run.status, run.stderr).toBe(0);
        const result = invoke("cc", "stop", stop("cc"));
        expect(decision(result)).toBe("allow");
        expect(result.output["systemMessage"]).toContain("Reused");
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );
  it("runs CI evidence independently of local hook storage", () => {
    configure({ ci: true }, false);
    writeFileSync(path.dirname(receiptPath()), "not a hook directory");
    const run = standaloneVerify("--ci", "--base", "HEAD", "--skip", "lint-scope");
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("Captured fresh");
  });

  it("reports producer stderr without storing it in receipts", () => {
    configure({ run: "echo browser-offline >&2; exit 69" });
    expect(standaloneVerify(...capture).stderr).toContain("browser-offline");
    expect(readFileSync(evidenceFile(), "utf8")).not.toContain("browser-offline");
  });

  it("shares the two-block budget and reports any remaining gap", () => {
    configure();
    expect(decision(invoke("cc", "stop", stop("cc")))).toBe("block");
    expect(decision(invoke("cc", "stop", stop("cc", true)))).toBe("block");
    const exhausted = invoke("cc", "stop", stop("cc", true));
    expect(decision(exhausted)).toBe("allow");
    expect(exhausted.output["systemMessage"]).toContain("NOT VERIFIED");
    expect(standaloneVerify(...quick).stderr).toContain("NOT VERIFIED");
  });

  it("warns instead of blocking again when the producer cannot run", () => {
    configure({ run: "od-missing-screenshot-program" });
    expect(decision(invoke("cc", "stop", stop("cc")))).toBe("block");
    const attempt = standaloneVerify(...capture);
    expect(attempt.status).toBe(2);
    expect(attempt.stderr).toContain("unavailable");
    const next = invoke("cc", "stop", stop("cc", true));
    expect(decision(next)).toBe("allow");
    expect(next.output["systemMessage"]).toContain("NOT VERIFIED");
    expect(next.output["systemMessage"]).toContain("unavailable");
    write("src/new.ts", "changed");
    expect(decision(invoke("cc", "stop", stop("cc", true)))).toBe("block");
  });

  it("skips unmatched paths and producers even with explicit capture", () => {
    configure({ paths: ["apps/**"], run: "exit 1" });
    expect(decision(invoke("cc", "stop", stop("cc")))).toBe("allow");
    const run = standaloneVerify(...capture);
    expect(run.status).toBe(0);
    expect(run.stdout).not.toContain("evidence/");
  });

  it("checks committed deletions without a configured Stop command", () => {
    configure({}, false);
    git("rm", "-f", "src/example.ts");
    git("commit", "-qm", "delete");
    invoke("cc", "post-tool", edit("cc"));
    expect(decision(invoke("cc", "stop", stop("cc")))).toBe("block");
  });

  it("selects an index-only change even after restoring the worktree", () => {
    configure();
    git("add", "src/example.ts");
    write("src/example.ts", css);
    expect(standaloneVerify(...quick).status).toBe(1);
    expect(decision(invoke("cc", "stop", stop("cc")))).toBe("block");
  });

  it.each([
    "exit 1",
    "true",
    'touch "$OD_HARNESS_EVIDENCE_FILE"',
    `${rule.run} && echo edit >> src/example.ts`,
  ])("rejects a failed or incomplete capture with %s", (run) => {
    configure({ run });
    expect(standaloneVerify(...capture).status).toBe(1);
    expect(decision(invoke("cc", "stop", stop("cc")))).toBe("block");
  });

  it("checks local receipts in quick and default modes and runs opted-in CI producers fresh", () => {
    configure();
    const ci = ["--ci", "--base", "HEAD", "--skip", "lint-scope"];
    expect(standaloneVerify(...ci).stderr).toContain("No CI checks");
    configure({ ci: true });
    const missing = standaloneVerify(...quick, "--json");
    expect(missing.status).toBe(1);
    expect(JSON.parse(missing.stdout)).toMatchObject({
      checks: [{ id: "evidence/shell.png", status: "failed" }],
    });
    expect(standaloneVerify(...ci).status).toBe(0);
    expect(existsSync(evidenceFile())).toBe(false);
    expect(standaloneVerify(...capture).status).toBe(0);
    expect(standaloneVerify("--skip", "lint-scope").status).toBe(0);
    expect(standaloneVerify(...ci).stdout).toContain("Captured fresh");
    write("unrelated.txt", "more change");
    expect(standaloneVerify(...quick).status).toBe(1);
  });
});
