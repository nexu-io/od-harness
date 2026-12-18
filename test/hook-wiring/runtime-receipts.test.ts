import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { VERSION } from "../../src/plugin/version.ts";
import {
  sandbox,
  root,
  git,
  write,
  invocation,
  invoke,
  decision,
  edit,
  stop,
  verifyForStop,
  standaloneVerify,
  verifyIn,
  receiptPath,
  cliEntry,
} from "./runtime-fixture.ts";

describe("post-tool feedback and Stop gate", () => {
  it.each([["od-harness"], ["pnpm exec od-harness"]])(
    "reuses a passing %s verify receipt in Stop and runs the check after another edit",
    (command) => {
      verifyForStop(["--quick"], undefined, command.split(" "));
      const verify = standaloneVerify("--quick");
      expect(verify.status, verify.stderr).toBe(0);
      const checks = path.join(root, "node_modules/checks");
      expect(readFileSync(checks, "utf8")).toBe("checked\n");

      expect(existsSync(receiptPath()), "standalone verify wrote its receipt").toBe(true);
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

  it.each(["", "\uFEFF"])("reuses a pnpm verify receipt with manifest prefix %j", (prefix) => {
    const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
    write(
      "package.json",
      prefix + JSON.stringify({ ...manifest, scripts: { verify: "od-harness verify --quick" } }),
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
    git("commit", "--allow-empty", "-qm", "CI head");
    verifyForStop(["--ci", "--base", "HEAD^"]);
    expect(standaloneVerify("--ci", "--base", "HEAD^", "--no-slot").status).toBe(0);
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
});
