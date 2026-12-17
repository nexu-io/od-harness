import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  css,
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
  receiptPath,
  cliEntry,
} from "./runtime-fixture.ts";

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
    git("commit", "--allow-empty", "-qm", "CI head");
    configure({ ci: true }, false);
    writeFileSync(path.dirname(receiptPath()), "not a hook directory");
    const run = standaloneVerify("--ci", "--base", "HEAD^", "--skip", "lint-scope");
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
    git("commit", "--allow-empty", "-qm", "CI head");
    const ci = ["--ci", "--base", "HEAD^", "--skip", "lint-scope"];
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
