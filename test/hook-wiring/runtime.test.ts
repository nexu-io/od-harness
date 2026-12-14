import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  sandbox,
  root,
  pkg,
  tmp,
  git,
  write,
  hooks,
  invocation,
  invoke,
  decision,
  bash,
  edit,
  stop,
} from "./runtime-fixture.ts";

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
