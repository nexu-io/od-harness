import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseJsonManifest } from "../../src/hook/runtime/installed.ts";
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

  it("allows adding, changing and removing branch base metadata during a session", () => {
    const key = "branch.feature/a.b.base";
    for (const args of [
      [key, "main"],
      [key, "develop"],
      ["--unset", key],
    ]) {
      const payload = bash("cc", "git status");
      expect(decision(invoke("cc", "pre-bash", payload))).toBe("allow");
      git("config", "--local", ...args);
      expect(invoke("cc", "post-tool", payload)).toEqual({ status: 0, stderr: "", output: {} });
      expect(invoke("cc", "stop", stop("cc"))).toEqual({ status: 0, stderr: "", output: {} });
    }
  });

  it.each([
    "remote.origin.url",
    "remote.origin.base",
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
    "H03 denies matching branches as a batch for %s even from a feature branch",
    (agent) => {
      const remote = path.join(sandbox, "origin.git");
      git("clone", "-q", "--bare", ".", remote);
      git("remote", "add", "origin", remote);
      git("commit", "--allow-empty", "-qm", "ahead on main");
      git("switch", "-qc", "feat/wiring");
      git("config", "push.default", "matching");
      for (const command of ["git push", "git push origin :", "git push origin +:"]) {
        const result = invoke(agent, "pre-bash", bash(agent, command));
        expect.soft(decision(result), command).toBe("deny");
        expect.soft(JSON.stringify(result.output)).toContain("matching branches");
      }
      for (const spec of ["HEAD", ":feat/wiring"]) {
        expect(decision(invoke(agent, "pre-bash", bash(agent, `git push origin ${spec}`)))).toBe(
          "allow",
        );
      }
      git("config", "remote.origin.push", "HEAD:refs/heads/feature");
      expect(decision(invoke(agent, "pre-bash", bash(agent, "git push origin")))).toBe("allow");
      git("config", "remote.origin.push", "+:");
      const configured = invoke(agent, "pre-bash", bash(agent, "git push origin"));
      expect(decision(configured)).toBe("deny");
      expect(JSON.stringify(configured.output)).toContain("matching branches");
    },
  );

  it.each([
    ["--is-inside-work-tree", "git push --no-follow-tags"],
    ["--is-inside-work-tree", "git push --no-follow-tags origin HEAD"],
    ["--is-inside-work-tree", "git push origin HEAD:refs/heads/topic"],
    ["HEAD^{commit}", "git push origin HEAD:refs/heads/topic"],
  ])("H01 denies exit 128 reading %s for %s", (match, command) => {
    git("config", "push.default", "current");
    if (!command.includes("--no-follow-tags")) {
      git("switch", "-qc", "feature");
      git("config", "push.followTags", "true");
      git("tag", "-am", "New release tag", "v1");
      const empty = path.join(sandbox, "empty.git");
      git("init", "-q", "--bare", empty);
      git("remote", "add", "origin", empty);
    }
    const { executable, args, options } = invocation("cc", "pre-bash");
    write(
      "fault.cjs",
      `
        const cp = require("node:child_process");
        const run = cp.spawnSync;
        cp.spawnSync = (bin, argv, opts) => bin === "git" && argv.includes(${JSON.stringify(match)})
          ? { status: 128, stdout: "", stderr: "" }
          : run(bin, argv, opts);
        require("node:module").syncBuiltinESMExports();
      `,
    );
    const result = spawnSync(executable, ["--require", "./fault.cjs", ...args], {
      ...options,
      // The runtime already verified the repository root, so check from a subdirectory.
      input: JSON.stringify(
        bash("cc", command, match === "--is-inside-work-tree" ? path.join(root, "src") : root),
      ),
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('"permissionDecision":"deny"');
    expect(result.stdout).toContain("Git rev-parse failed (exit 128)");
  });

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

  it.each([
    ["catalog:", "catalog: { '@opendesignai/harness': '' }"],
    ["catalog:", "catalog: broken"],
    ["catalog:", "catalogs: [preview]"],
    ["catalog:", "just a string"],
    ["catalog:preview", "catalogs: { preview: [] }"],
    ["catalog:default", "catalogs: { default: { '@opendesignai/harness': '  ' } }"],
  ])("warns without blocking on malformed %s data in %s", (specifier, yaml) => {
    write(
      "package.json",
      JSON.stringify({ devDependencies: { "@opendesignai/harness": specifier } }),
    );
    write("pnpm-workspace.yaml", yaml);
    const session = { cwd: root, session_id: "fixture-session", source: "startup" };
    expect(invoke("cc", "session-start", session)).toMatchObject({
      status: 0,
      stderr: "",
      output: {
        systemMessage:
          "od-harness could not verify its installed version. Check the catalog in pnpm-workspace.yaml.",
      },
    });
  });

  it("compares the installed version with a BOM-prefixed package.json", () => {
    const session = { cwd: root, session_id: "fixture-session", source: "startup" };
    write("package.json", '\uFEFF{"dependencies":{"@opendesignai/harness":"2.0.0"}}');
    expect(invoke("cc", "session-start", session).output["systemMessage"]).toContain(
      "version differs",
    );
    write("package.json", '\uFEFF{"dependencies":{"@opendesignai/harness":"1.0.0"}}');
    expect(invoke("cc", "session-start", session)).toEqual({ status: 0, stderr: "", output: {} });
  });

  it.each(["[]", "42", "null"])("rejects a non-object package.json root (%s)", (manifest) => {
    expect(() => parseJsonManifest(manifest)).toThrow("package.json must contain a JSON object");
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
    write("pnpm-workspace.yaml", "catalogs: { preview: {} }");
    expect(invoke("cc", "session-start", session).output).toEqual({});
    for (const yaml of ["catalogs: [", `catalogs: { preview: { '${pkgName}': 42 } }`]) {
      write("pnpm-workspace.yaml", yaml);
      expect(invoke("cc", "session-start", session).output["systemMessage"]).toContain(
        "could not verify",
      );
    }
    rmSync(path.join(root, "pnpm-workspace.yaml"));
    mkdirSync(path.join(root, "pnpm-workspace.yaml"));
    expect(invoke("cc", "session-start", session).output["systemMessage"]).toContain(
      "could not verify",
    );
  });

  it("reports a missing Oxlint install with one actionable line", () => {
    rmSync(path.join(root, "node_modules/oxlint"));
    const result = invoke("cc", "post-tool", edit("cc"));
    expect(result.output["systemMessage"]).toBe(
      "Oxlint is not installed. Run npm ci or pnpm install --frozen-lockfile.",
    );
  });
});
