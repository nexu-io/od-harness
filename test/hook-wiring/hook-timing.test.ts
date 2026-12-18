import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi, type TestContext } from "vitest";
import { childEnv } from "../../src/cli/child-env.ts";
import { measure, reasonCategory } from "./hook-timing.ts";
import { CORPUS } from "./cross-agent-corpus.ts";
import { Fixture } from "./cross-agent-harness.ts";

function timingDirectory({ onTestFinished }: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), "od-timings-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

it.for(["cc", "codex"] as const)(
  "captures %s Pre phases without copying the payload",
  async (agent, context) => {
    const dir = timingDirectory(context);
    context.onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    vi.stubEnv("OD_HARNESS_TEST_TIMINGS", dir);
    const fixture = new Fixture();
    context.onTestFinished(() => fixture.dispose());
    const item = CORPUS.find(({ id }) => id === "sh-test")!;
    const result = await fixture.observeWith(agent, item, { session_id: "private-canary" });
    expect(result.decision).toBe("allow");
    expect(result.audit).toMatchObject({ ruleId: "allow" });
    const files = readdirSync(dir);
    expect(files).toHaveLength(1);
    const raw = readFileSync(path.join(dir, files[0]!), "utf8");
    for (const value of ["private-canary", "pnpm test", fixture.root, "CLAUDE_PROJECT_DIR"])
      expect(raw).not.toContain(value);
    const row = JSON.parse(raw);
    expect(row.child.phases).not.toHaveProperty("beforeShell");
    expect(row).toMatchObject({
      agent,
      id: "sh-test",
      decision: "allow",
      ruleId: "allow",
      reason: "allow",
      status: 0,
      parent: { spawnMs: expect.any(Number), exitMs: expect.any(Number), firstByteMs: null },
      child: {
        loadMs: expect.any(Number),
        runMs: expect.any(Number),
        phases: {
          readStdin: expect.any(Number),
          repositories: expect.any(Number),
          hookConfig: expect.any(Number),
          beforeTool: expect.any(Number),
          evaluatePreToolCall: expect.any(Number),
          recordDecision: expect.any(Number),
          readPackageScriptBodies: expect.any(Number),
          lockFile: expect.any(Number),
          updateState: expect.any(Number),
          worktreeStatus: expect.any(Number),
          worktreeSnapshot: expect.any(Number),
          protectedSnapshot: expect.any(Number),
          renderHookOutput: expect.any(Number),
          write: expect.any(Number),
        },
        git: expect.arrayContaining([
          expect.objectContaining({
            command: "rev-parse",
            ms: expect.any(Number),
            budget: expect.any(Number),
          }),
        ]),
      },
    });
  },
);

const label = { agent: "cc", id: "sh-test", mode: "enforce", launcher: "sh", call: 1 };

it("keeps the original timeout and parent sample when child JSON is truncated", async (context) => {
  const dir = timingDirectory(context);
  const timeout = new Error("process timed out");
  const measurement = measure(
    dir,
    dir,
    label,
    async (parent) => {
      parent.killed = true;
      writeFileSync(path.join(dir, "phases.json"), "{");
      throw timeout;
    },
    () => {
      throw new Error("unexpected observation");
    },
  );
  await expect(measurement).rejects.toBe(timeout);
  const files = readdirSync(dir).filter((name) => name !== "phases.json");
  expect(files).toHaveLength(1);
  expect(JSON.parse(readFileSync(path.join(dir, files[0]!), "utf8"))).toMatchObject({
    reason: "parent-killed",
    child: null,
  });
});

it("keeps the observation failure when the sample directory is missing", async (context) => {
  const dir = timingDirectory(context);
  const failure = new Error("invalid output");
  const measurement = measure(
    path.join(dir, "missing"),
    dir,
    label,
    async () => ({ status: 0, stdout: "{", stderr: "" }),
    () => {
      throw failure;
    },
  );
  await expect(measurement).rejects.toBe(failure);
});

it("reports sample write failures after a successful observation", async (context) => {
  const dir = timingDirectory(context);
  const measurement = measure(
    path.join(dir, "missing"),
    dir,
    label,
    async () => ({ status: 0, stdout: "", stderr: "" }),
    () => ({ decision: "allow", text: "", audit: { ruleId: "allow" } }),
  );
  await expect(measurement).rejects.toMatchObject({ code: "ENOENT" });
});

it("distinguishes deadline failures from Git timeouts and policy denies", () => {
  expect(
    reasonCategory("hook exceeded its internal deadline; command blocked.", "hook-error"),
  ).toBe("deadline");
  expect(
    reasonCategory(
      "Git is unavailable or did not complete (ETIMEDOUT); command blocked.",
      "hook-error",
    ),
  ).toBe("git-timeout");
  expect(reasonCategory("bad config; command blocked.", "hook-error")).toBe("hook-error");
  expect(reasonCategory("hook exceeded its internal deadline", "git-bypass-hooks")).toBe("policy");
});

// Shell simulations only. A clean compile cache per pair preserves the first Pre call.
const windowsTiming =
  process.platform === "win32" && Boolean(childEnv({})["OD_HARNESS_TEST_TIMINGS"]);
it.runIf(windowsTiming).for(["cmd", "powershell"] as const)(
  "measures the first and second Codex Pre via %s",
  async (shell, { onTestFinished }) => {
    const fixture = new Fixture(undefined, shell);
    onTestFinished(() => fixture.dispose());
    const item = CORPUS.find(({ id }) => id === "sh-read")!;
    for (let i = 0; i < 2; i++) {
      const seen = await fixture.observe("codex", item);
      expect(seen.decision).toBe("allow");
      expect(seen.audit).toMatchObject({ ruleId: "allow" });
    }
  },
);
