import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { childEnv } from "../../src/cli/child-env.ts";
import { readHarnessHooks } from "../../src/cli/config.ts";
import { normalizeHookPayload } from "../../src/hook/adapters/normalize.ts";
import { renderHookOutput } from "../../src/hook/adapters/render.ts";
import { HookIO } from "../../src/hook/runtime/io.ts";
import { reviewPatches } from "../../src/hook/runtime/review-diff.ts";
import { snapshotForVerifyReceipt, writeVerifyReceipt } from "../../src/hook/runtime/receipt.ts";
import * as reviewer from "../../src/hook/runtime/reviewer.ts";
import { afterTool, beforeTool, stop } from "../../src/hook/runtime/session.ts";
import {
  hasUnverifiedStop,
  repoState,
  stateDirectory,
  updateState,
} from "../../src/hook/runtime/state.ts";
import type { AgentKind } from "../../src/hook/types.ts";
import { createRepo, type TempRepo } from "../cli/repo.ts";

const file = "src/check.ts";
const original =
  "/** @throws {ReadError} Callers retry a failed read. */\nexport function read() { return store.read(); }\n";
const modified = original.replace(
  "return store.read();",
  "try { return store.read(); } catch { return null; }",
);
let repo: TempRepo;
let base: string;

function config(target: TempRepo, enabled?: boolean, exit = 0, mode?: "advisory") {
  target.write(
    ".harness/config.json",
    JSON.stringify({
      hooks: {
        mode,
        independentReview: enabled,
        stopCommand: [process.execPath, "-e", `process.exit(${exit})`],
      },
    }),
  );
}

// Commit once, then give each test its own worktree, Git state and hook state.
let template: TempRepo;
let initial: string;
beforeAll(() => {
  template = createRepo();
  template.write(".gitignore", ".tmp/\n");
  config(template, true);
  template.write(file, original);
  initial = template.commit();
}, 30_000);
afterAll(() => template.cleanup());

beforeEach(() => {
  repo = createRepo(template);
  base = initial;
  const tmp = path.join(repo.dir, ".tmp");
  mkdirSync(tmp);
  for (const key of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(key, tmp);
  vi.stubEnv("OD_HARNESS_HOOK_LOG", "");
  vi.stubEnv("OD_HARNESS_BASE", base);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  repo.cleanup();
});

async function dirty(agent: AgentKind) {
  await updateState(new HookIO(5000), agent, "session", (state) => {
    const entry = repoState(state, repo.dir, repo.dir);
    entry.dirty = true;
    entry.revision = (entry.revision ?? 0) + 1;
  });
}

function finish(agent: AgentKind, round = "first", active = false, timeout = 8000) {
  const payload =
    agent === "agy"
      ? {
          conversationId: "session",
          fullyIdle: true,
          terminationReason: "NO_TOOL_CALL",
          lastUserInput: round,
          executionNum: Number(active),
        }
      : {
          session_id: "session",
          stop_hook_active: active,
          ...(round && { turn_id: round, prompt_id: round }),
        };
  const input = normalizeHookPayload(agent, "stop", { ...payload, cwd: repo.dir });
  const project = { root: repo.dir, projectRoot: repo.dir, config: readHarnessHooks(repo.dir) };
  return stop(new HookIO(timeout), input, project, [project], "linux");
}

function report() {
  const cli = path.resolve(import.meta.dirname, "../../src/cli/index.ts");
  return JSON.parse(
    execFileSync(process.execPath, [cli, "hooks", "report", "--format", "json"], {
      encoding: "utf8",
    }),
  );
}

function patches() {
  return reviewPatches(new HookIO(5000), repo.dir, base);
}

it("reports advisory findings without counting a review block", async () => {
  config(repo, true, 0, "advisory");
  vi.spyOn(reviewer, "runReviewer").mockResolvedValue(["Check ReadError."]);
  repo.write(file, modified);
  await dirty("cc");
  expect(await finish("cc")).toMatchObject({
    decision: "allow-with-notice",
    notice: expect.stringContaining("Check ReadError."),
  });
  expect(hasUnverifiedStop(repo.dir)).toBe(true);
  expect(report().independentReview).toEqual({ triggered: 1, blocked: 0 });
});

it("selects changed risk lines, test files and gate thresholds across the index and worktree", () => {
  repo.write(file, original + "export const build = 2;\n");
  repo.write("docs/contract.md", "test throw expect @throws eslint-disable\n");
  expect(patches()).toEqual([]);
  repo.write(file, modified);
  repo.stage(file);
  repo.write(file, original);
  repo.write("test/removed.spec.ts", "runExample();\n");
  repo.write("vitest.config.ts", "export const coverage = {\n lines: 32,\n};\n");
  const selected = patches();
  expect(selected.map((p) => [p.path, p.view])).toEqual([
    [file, "index"],
    ["test/removed.spec.ts", "worktree"],
    ["vitest.config.ts", "worktree"],
  ]);
  expect(selected[0]?.diff).toContain("@throws {ReadError}");
  repo.write(file, modified);
  repo.commit("committed fix");
  expect(patches().map((p) => p.view)).toEqual(["worktree", "worktree", "worktree"]);
});

it("selects removed assertions and added disables, even in a path with spaces", () => {
  repo.write("src/old assert.ts", "assert(balance > 0);\n");
  base = repo.commit();
  repo.remove("src/old assert.ts");
  repo.write(file, "// eslint-disable-next-line no-console\n" + original);
  expect(patches().map((p) => p.path)).toEqual([file, "src/old assert.ts"]);
});

it.each(["cc", "codex", "agy"] as const)(
  "returns the finding through the %s Stop protocol once",
  async (agent) => {
    const reason = file + ":2 — Return the original ReadError so the caller retries.";
    const review = vi.spyOn(reviewer, "runReviewer").mockResolvedValue([reason]);
    repo.write(file, modified);
    await dirty(agent);
    const blocked = renderHookOutput(agent, "stop", await finish(agent));
    expect(JSON.parse(blocked.stdout)).toEqual({
      decision: agent === "agy" ? "continue" : "block",
      reason: expect.stringContaining(reason),
    });
    expect(JSON.parse(blocked.stdout).reason).toContain("Verify each against the code");
    const allowed = renderHookOutput(agent, "stop", await finish(agent, "first", true));
    expect(allowed.stderr + allowed.stdout).toContain("NOT VERIFIED:");
    expect(hasUnverifiedStop(repo.dir)).toBe(true);
    expect(review).toHaveBeenCalledTimes(1);
    const stats = report();
    expect(stats.independentReview).toEqual({ triggered: 1, blocked: 1 });
    expect(stats.groups).toContainEqual(
      expect.objectContaining({ agent, decision: "block", ruleId: "independent-review", count: 1 }),
    );
    const dir = stateDirectory(false);
    const log = readFileSync(
      path.join(
        dir,
        readdirSync(dir).find((name) => name.endsWith(".jsonl"))!,
      ),
      "utf8",
    );
    expect(JSON.parse(log).reviewResult).toBe("finding");
    expect(log).not.toContain(file);
    expect(log).not.toContain("ReadError");
    repo.write(file, modified.replace("return null;", "throw new Error();"));
    await dirty(agent);
    await finish(agent, "first", true);
    expect(review).toHaveBeenCalledTimes(1);
    await dirty(agent);
    review.mockResolvedValue([]);
    expect(await finish(agent, "second")).toEqual({ decision: "allow" });
    expect(review).toHaveBeenCalledTimes(2);
    expect(hasUnverifiedStop(repo.dir)).toBe(false);
  },
);

it("uses the remaining shared Stop budget after verification turns green", async () => {
  const review = vi
    .spyOn(reviewer, "runReviewer")
    .mockResolvedValue(["Fix the exception contract."]);
  config(repo, true, 2);
  repo.write(file, modified);
  await dirty("cc");
  expect((await finish("cc")).decision).toBe("block");
  expect((await finish("cc", "first", true)).decision).toBe("block");
  expect(review).not.toHaveBeenCalled();
  config(repo, true);
  await dirty("cc");
  expect(await finish("cc", "first", true)).toMatchObject({
    decision: "allow-with-notice",
    notice: expect.stringContaining("NOT VERIFIED:"),
  });
  expect(report().independentReview).toEqual({ triggered: 1, blocked: 0 });
});

it("skips Q&A, clean or documentation-only sessions and the default configuration", async () => {
  const review = vi.spyOn(reviewer, "runReviewer").mockResolvedValue([]);
  repo.write(file, modified);
  await finish("cc");
  repo.write(file, original);
  await dirty("cc");
  await finish("cc");
  repo.write("readme.md", "catch / throw");
  await dirty("cc");
  await finish("cc");
  config(repo);
  repo.write(file, modified);
  await dirty("cc");
  await finish("cc");
  expect(review).not.toHaveBeenCalled();
  expect(report().independentReview).toEqual({ triggered: 0, blocked: 0 });
});

it("reserves a single review on concurrent Stop deliveries", async () => {
  const review = vi.spyOn(reviewer, "runReviewer").mockResolvedValue([]);
  repo.write(file, modified);
  await dirty("cc");
  await Promise.all([finish("cc"), finish("cc")]);
  expect(review).toHaveBeenCalledTimes(1);
  expect(report().independentReview).toEqual({ triggered: 1, blocked: 0 });
});

it.skipIf(process.platform === "win32")(
  "times out an unresponsive CLI and records a single unavailable review",
  async () => {
    repo.write(
      ".tmp/claude",
      "#!/usr/bin/env node\nprocess.stdin.resume(); setInterval(() => {}, 1000);\n",
    );
    chmodSync(path.join(repo.dir, ".tmp/claude"), 0o700);
    vi.stubEnv("PATH", [path.join(repo.dir, ".tmp"), childEnv({}).PATH].join(path.delimiter));
    repo.write(file, modified);
    await dirty("cc");
    const run = reviewer.runReviewer;
    vi.spyOn(reviewer, "runReviewer").mockImplementation((cwd, input) => run(cwd, input, 150));
    const outcome = await finish("cc");
    expect(outcome).toMatchObject({
      decision: "allow-with-notice",
      notice: expect.stringContaining("Reviewer timed out"),
    });
    expect(hasUnverifiedStop(repo.dir)).toBe(true);
    expect(await finish("cc", "first", true)).toEqual({ decision: "allow" });
    expect(report().independentReview).toEqual({ triggered: 1, blocked: 0 });
  },
);

it("still reviews a change with a matching verify receipt", async () => {
  repo.write(
    ".harness/config.json",
    JSON.stringify({
      hooks: {
        independentReview: true,
        stopCommand: ["od-harness", "verify", "--quick"],
      },
    }),
  );
  repo.write(file, modified);
  await dirty("cc");
  const receipt = snapshotForVerifyReceipt(repo.dir, base, "quick", false);
  expect(receipt).toBeDefined();
  writeVerifyReceipt(receipt!, 0);
  const review = vi.spyOn(reviewer, "runReviewer").mockResolvedValue([]);
  expect(await finish("cc")).toMatchObject({
    decision: "allow-with-notice",
    notice: expect.stringContaining("Reused"),
  });
  expect(review).toHaveBeenCalledTimes(1);
});

it("discards a verdict for a diff that moved during the review", async () => {
  repo.write(file, modified);
  await dirty("cc");
  vi.spyOn(reviewer, "runReviewer").mockImplementation(async () => {
    repo.write(file, original);
    return ["A stale finding."];
  });
  expect(await finish("cc")).toMatchObject({
    decision: "allow-with-notice",
    notice: expect.stringContaining("moved during independent review"),
  });
  expect(report().independentReview).toEqual({ triggered: 1, blocked: 0 });
});

it.skipIf(process.platform === "win32")(
  "validates a fresh CLI's verdict and sends only the selected changes",
  async () => {
    const shim = ".tmp/claude";
    const reason = "Propagate ReadError so the caller can retry.";
    const body = `
    const fs = require("node:fs");
    const args = process.argv.slice(2);
    const prompt = fs.readFileSync(args[args.indexOf("--system-prompt-file") + 1], "utf8");
    const input = JSON.parse(fs.readFileSync(0, "utf8"));
    if (input.length !== 1 || input[0].path !== "src/check.ts" || !input[0].diff.includes("@throws")
      || !prompt.includes("Independent review") || !prompt.includes("od/no-swallowed-catch")
      || !args.includes("--safe-mode") || args[args.indexOf("--tools") + 1] !== ""
      || args.includes("--resume") || process.cwd() === ${JSON.stringify(repo.dir)}) process.exit(1);
    console.log(JSON.stringify({is_error:false,result:JSON.stringify({findings:[{
      path:input[0].path, line:2, reason:${JSON.stringify(reason)}
    }]})}));
  `;
    repo.write(shim, "#!/usr/bin/env node\n" + body);
    chmodSync(path.join(repo.dir, shim), 0o700);
    vi.stubEnv("PATH", [path.join(repo.dir, ".tmp"), childEnv({}).PATH].join(path.delimiter));
    repo.write(file, modified);
    repo.write("notes.md", "Writer's explanation");
    await dirty("codex");
    expect(await finish("codex")).toMatchObject({
      decision: "block",
      reason: expect.stringContaining(file + ":2 — " + reason),
    });
    repo.write(shim, "#!/usr/bin/env node\n" + body.replace("line:2", "line:999"));
    await dirty("codex");
    expect(await finish("codex", "second")).toMatchObject({
      decision: "allow-with-notice",
      notice: expect.stringContaining("invalid verdict"),
    });
  },
);

it("reviews a log-only edit inside an existing catch", () => {
  repo.write(
    file,
    "/** @throws {ReadError} */\ntry { work(); } catch (error) {\n  return null;\n}\n",
  );
  base = repo.commit();
  repo.write(
    file,
    readFileSync(path.join(repo.dir, file), "utf8").replace(
      "  return",
      "  console.error(error);\n  return",
    ),
  );
  expect(patches()).toHaveLength(1);
});

it("reports a missing reviewer executable", async () => {
  vi.stubEnv("PATH", path.join(repo.dir, ".tmp"));
  await expect(reviewer.runReviewer(repo.dir, [], 5000)).rejects.toThrow("Reviewer unavailable");
});

it("reviews only session-touched paths on a branch with an existing risky diff", async () => {
  const review = vi.spyOn(reviewer, "runReviewer").mockResolvedValue([]);
  repo.write(file, modified);
  repo.commit("earlier risky change");
  // Each delivery gets its own budget. The tool and earlier Stop calls run between deliveries.
  const project = { root: repo.dir, projectRoot: repo.dir, config: readHarnessHooks(repo.dir) };
  const payload = {
    cwd: repo.dir,
    session_id: "session",
    tool_name: "Bash",
    tool_input: { command: "update documentation" },
  };
  const shellUpdate = async (edit: () => void) => {
    await beforeTool(
      new HookIO(8000),
      normalizeHookPayload("cc", "pre-bash", payload),
      [project],
      "linux",
    );
    edit();
    await afterTool(
      new HookIO(8000),
      normalizeHookPayload("cc", "post-tool", payload),
      [project],
      project,
      "linux",
      undefined,
    );
  };
  await shellUpdate(() => {
    repo.write("guide.md", "throw");
    repo.commit("docs only");
  });
  await finish("cc");
  const edit = {
    cwd: repo.dir,
    session_id: "session",
    tool_name: "Write",
    tool_input: { file_path: "guide.md" },
  };
  repo.write("guide.md", "catch");
  await afterTool(
    new HookIO(8000),
    normalizeHookPayload("cc", "post-tool", edit),
    [project],
    project,
    "linux",
    undefined,
  );
  await finish("cc", "second");
  expect(review).not.toHaveBeenCalled();

  await shellUpdate(() => {
    repo.write("src/new.ts", "throw new Error();");
    repo.commit("new handler");
  });
  await finish("cc", "third");
  expect(review).toHaveBeenCalledTimes(1);
  expect(review.mock.calls[0]?.[1].map((patch) => patch.path)).toEqual(["src/new.ts"]);
});
it.each(["\r", "\u2028", "\u2029"])(
  "keeps later Git hunks after inline file-header text (%j)",
  (separator) => {
    const gap = "const unchanged = 1;\n".repeat(32);
    repo.write(file, "// original\n" + gap + "read();\n");
    base = repo.commit();
    repo.write(
      file,
      "// label" + separator + "diff --git a/sample b/sample\n" + gap + "assert(read());\n",
    );
    const selected = patches();
    expect(selected).toHaveLength(1);
    expect(selected[0]?.diff).toContain("+assert(read());");
    expect(selected[0]?.diff).toContain(separator + "diff --git ");
  },
);

it.each([
  ["cc", ""],
  ["codex", ""],
  ["agy", "same prompt"],
] as const)(
  "releases a clean review for %s when successive rounds have the same identifier",
  async (agent, round) => {
    const review = vi.spyOn(reviewer, "runReviewer").mockResolvedValue([]);
    for (const edit of [modified, modified.replace("null", "undefined")]) {
      repo.write(file, edit);
      await dirty(agent);
      expect(await finish(agent, round)).toEqual({ decision: "allow" });
    }
    expect(review).toHaveBeenCalledTimes(2);
  },
);

it.each(["owner exited", "deadline expired", "legacy"])(
  "settles an interrupted reservation once (%s)",
  async (scenario) => {
    const review = vi.spyOn(reviewer, "runReviewer").mockResolvedValue([]);
    repo.write(file, modified);
    await dirty("cc");
    // Seed the same persisted state a Stop owner leaves behind before writing its verdict.
    const pid =
      scenario === "owner exited" ? spawnSync(process.execPath, ["-e", ""]).pid : process.pid;
    await updateState(new HookIO(5000), "cc", "session", (state) => {
      state.stopProgress[repo.dir] = {
        blocks: 0,
        review: {
          root: repo.dir,
          fingerprint: "older change",
        },
      };
      if (scenario !== "legacy")
        state.stopProgress[repo.dir]!.review!.owner = {
          id: "old",
          pid,
          expiresAt: Date.now() + (scenario === "deadline expired" ? -1 : 60000),
        };
    });
    expect((await finish("cc", "")).decision).toBe("allow-with-notice");
    expect(hasUnverifiedStop(repo.dir)).toBe(true);
    expect(report().independentReview).toEqual({ triggered: 1, blocked: 0 });
    expect(await finish("cc", "")).toEqual({ decision: "allow" });
    expect(review).not.toHaveBeenCalled();
    expect(report().independentReview.triggered).toBe(1);
    await dirty("cc");
    expect(await finish("cc", "")).toEqual({ decision: "allow" });
    expect(review).toHaveBeenCalledTimes(1);
  },
);

it("marks an unavailable Stop when the session revision changes during review", async () => {
  repo.write(file, modified);
  await dirty("cc");
  vi.spyOn(reviewer, "runReviewer").mockImplementation(async () => {
    await dirty("cc");
    return [];
  });
  expect(await finish("cc")).toMatchObject({
    decision: "allow-with-notice",
    notice: expect.stringContaining("worktree changed during"),
  });
  expect(hasUnverifiedStop(repo.dir)).toBe(true);
  expect(report().independentReview).toEqual({ triggered: 1, blocked: 0 });
});

it("selects rejection callbacks, JVM and e2e tests, and dedicated gate configuration edits", () => {
  const files = [
    "src/read.ts",
    "src/FooTest.java",
    "src/FooSpec.kt",
    "src/tests.ts",
    "e2e/login.ts",
    "tsconfig.build.json",
    "knip.json",
    "knip.config.ts",
    ".oxlintrc.jsonc",
    "oxlint.config.ts",
  ];
  for (const name of files)
    repo.write(name, name === "src/read.ts" ? "load().then(ok, fallback);\n" : "updated\n");
  repo.write("src/plain.ts", "load().then(ok);\n");
  expect(
    patches()
      .map((p) => p.path)
      .toSorted(),
  ).toEqual(files.toSorted());
});

it("selects edits in a catch context without treating inline header text as a new hunk", () => {
  const before = "try { work(); } catch (err) {\n  // tag\u2028@@ -1 +1 @@\n  pending = true;\n}\n";
  repo.write(file, before);
  base = repo.commit();
  repo.write(file, before.replace("pending = true", "pending = false"));
  expect(patches().map((p) => p.path)).toEqual([file]);
});

it("keeps the review attempt and one block for the continuation after evidence collection", async () => {
  const review = vi
    .spyOn(reviewer, "runReviewer")
    .mockResolvedValue(["Fix the exception contract."]);
  repo.write(file, modified);
  repo.write(
    ".harness/config.json",
    JSON.stringify({
      hooks: { independentReview: true, stopCommand: [process.execPath, "-e", "process.exit(0)"] },
      verify: {
        lint: false,
        size: false,
        ratchet: false,
        evidence: [
          {
            id: "read.json",
            kind: "http",
            paths: ["src/**"],
            run: 'printf "{}" > "$OD_HARNESS_EVIDENCE_FILE"',
          },
        ],
      },
    }),
  );
  await dirty("cc");
  expect(await finish("cc")).toMatchObject({
    decision: "block",
    reason: expect.stringContaining("read.json"),
  });
  expect(review).not.toHaveBeenCalled();
  const cli = path.resolve(import.meta.dirname, "../../src/cli/index.ts");
  execFileSync(process.execPath, [cli, "verify", "--quick", "--skip", "lint-scope", "--evidence"], {
    cwd: repo.dir,
    env: childEnv({}),
    stdio: "pipe",
  });
  expect(await finish("cc", "first", true)).toMatchObject({
    decision: "block",
    reason: expect.stringContaining("Fix the exception contract."),
  });
  expect(review).toHaveBeenCalledTimes(1);
  expect((await finish("cc", "first", true)).decision).toBe("allow-with-notice");
});

it("rechecks unavailable evidence after a clean review without another edit", async () => {
  const review = vi.spyOn(reviewer, "runReviewer").mockResolvedValue([]);
  repo.write(file, modified);
  repo.write(
    ".harness/config.json",
    JSON.stringify({
      hooks: { independentReview: true, stopCommand: [process.execPath, "-e", "process.exit(0)"] },
      verify: {
        lint: false,
        size: false,
        ratchet: false,
        evidence: [
          {
            id: "read.json",
            kind: "http",
            paths: ["src/**"],
            run: 'test -f .tmp/ready || exit 69; printf "{}" > "$OD_HARNESS_EVIDENCE_FILE"',
          },
        ],
      },
    }),
  );
  await dirty("cc");
  const collect = () =>
    spawnSync(
      process.execPath,
      [
        path.resolve(import.meta.dirname, "../../src/cli/index.ts"),
        "verify",
        "--quick",
        "--skip",
        "lint-scope",
        "--evidence",
      ],
      {
        cwd: repo.dir,
        env: childEnv({}),
        stdio: "pipe",
      },
    );
  expect(collect().status).toBe(2);
  expect(await finish("cc")).toMatchObject({
    decision: "allow-with-notice",
    notice: expect.stringContaining("unavailable"),
  });
  expect(hasUnverifiedStop(repo.dir)).toBe(true);
  expect((await finish("cc", "first", true)).decision).toBe("allow-with-notice");
  repo.write(".tmp/ready", "yes");
  expect(collect().status).toBe(0);
  expect((await finish("cc", "first", true)).decision).toBe("allow");
  expect(hasUnverifiedStop(repo.dir)).toBe(false);
  expect(review).toHaveBeenCalledTimes(1);
});
