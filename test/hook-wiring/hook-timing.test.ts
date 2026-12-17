import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { childEnv } from "../../src/cli/child-env.ts";
import { reasonCategory } from "./hook-timing.ts";
import { CORPUS } from "./cross-agent-corpus.ts";
import { Fixture } from "./cross-agent-harness.ts";

it.for(["cc", "codex"] as const)(
  "captures %s Pre phases without copying the payload",
  async (agent, { onTestFinished }) => {
    const dir = mkdtempSync(path.join(tmpdir(), "od-timings-"));
    onTestFinished(() => {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    });
    vi.stubEnv("OD_HARNESS_TEST_TIMINGS", dir);
    const fixture = new Fixture();
    onTestFinished(() => fixture.dispose());
    const item = CORPUS.find(({ id }) => id === "sh-test")!;
    const result = await fixture.observeWith(agent, item, { session_id: "private-canary" });
    expect(result.decision).toBe("allow");
    expect(result.audit).toMatchObject({ ruleId: "allow" });
    const files = readdirSync(dir);
    expect(files).toHaveLength(1);
    const raw = readFileSync(path.join(dir, files[0]!), "utf8");
    for (const value of ["private-canary", "pnpm test", fixture.root, "CLAUDE_PROJECT_DIR"])
      expect(raw).not.toContain(value);
    expect(JSON.parse(raw)).toMatchObject({
      agent,
      id: "sh-test",
      decision: "allow",
      ruleId: "allow",
      status: 0,
      parent: { spawnMs: expect.any(Number), exitMs: expect.any(Number), firstByteMs: null },
      child: {
        loadMs: expect.any(Number),
        runMs: expect.any(Number),
        phases: {
          readStdin: expect.any(Number),
          repositories: expect.any(Number),
          hookConfig: expect.any(Number),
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
