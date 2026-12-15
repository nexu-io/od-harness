import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  sandbox,
  root,
  tmp,
  git,
  write,
  invocation,
  invoke,
  decision,
  bash,
  edit,
  stop,
  dirtyForStop,
} from "./runtime-fixture.ts";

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
      expect(decision(result), JSON.stringify(result.output)).toBe("deny");
      expect(JSON.stringify(result.output)).toContain("refs/tags/v-new");
    }
    expect(
      invoke("cc", "pre-bash", bash("cc", "git push --no-follow-tags origin feat/wiring")).output,
    ).toEqual({});
  });

  it.each(["cc", "codex", "agy"] as const)(
    "E06 denies an unverifiable release tag on %s",
    (agent) => {
      git("switch", "-qc", "feat/wiring");
      git("config", "push.followTags", "true");
      git("tag", "-am", "New release tag", "v-new");
      git("remote", "add", "origin", path.join(sandbox, "absent.git"));
      const result = invoke(agent, "pre-bash", bash(agent, "git push origin feat/wiring"));
      expect(decision(result)).toBe("deny");
      expect(JSON.stringify(result.output)).toContain("Could not verify remote release tags");
    },
  );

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
