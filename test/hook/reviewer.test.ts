import { ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { thenWithRejectionHandler } from "../../src/hook/runtime/review-diff.ts";
import { runReviewer } from "../../src/hook/runtime/reviewer.ts";
import { createRepo, type TempRepo } from "../cli/repo.ts";

let repo: TempRepo;
let scratch: string;

beforeEach(() => {
  repo = createRepo();
  scratch = path.join(repo.dir, "scratch");
  mkdirSync(scratch);
  const bin = path.join(repo.dir, "bin");
  repo.write("bin/claude", '#!/usr/bin/env node\nrequire("./review.cjs");\n');
  chmodSync(path.join(bin, "claude"), 0o700);
  repo.write("bin/claude.cmd", `@"${process.execPath}" "%~dp0review.cjs" %*\r\n`);
  vi.stubEnv("PATH", [bin, path.dirname(process.execPath)].join(path.delimiter));
});

afterEach(() => {
  vi.unstubAllEnvs();
  repo.cleanup();
});

function stub(check: string, rows = "[]") {
  repo.write(
    "bin/review.cjs",
    `
    const fs = require("node:fs");
    const patches = JSON.parse(fs.readFileSync(0, "utf8"));
    ${check}
    console.log(JSON.stringify({ is_error: false, result: JSON.stringify({ findings: ${rows} }) }));
  `,
  );
}

it("passes Claude authentication and routing, and excludes unrelated and parent-session variables", async () => {
  const excluded = [
    "OPENAI_API_KEY",
    "GH_TOKEN",
    "AWS_SECRET_ACCESS_KEY",
    "CLAUDE_PROJECT_DIR",
    "CLAUDECODE",
    "CLAUDE_ENV_FILE",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_SSE_PORT",
    "NODE_OPTIONS",
    "ANTHROPIC_UNRELATED_SECRET",
    "LC_UNRELATED_SECRET",
    "ANTHROPIC_FOUNDRY_API_KEY",
    "NODE_V8_COVERAGE",
  ];
  vi.stubEnv("CLAUDE_CODE_USE_FOUNDRY", "0");
  for (const key of excluded) vi.stubEnv(key, key === "NODE_OPTIONS" ? "--no-warnings" : "fixture");
  for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "HTTPS_PROXY", "LC_TIME"])
    vi.stubEnv(key, "fixture");
  stub(`
    if (${JSON.stringify(excluded)}.some(key => key in process.env)) process.exit(1);
    if (!["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "HTTPS_PROXY", "LC_TIME"]
      .every(key => process.env[key] === "fixture")) process.exit(2);
  `);
  await expect(runReviewer(scratch, [], 5000)).resolves.toEqual([]);
});

it("reads the replacement prompt from a private file outside the empty working directory", async () => {
  stub(`
    const args = process.argv.slice(2);
    const prompt = args[args.indexOf("--system-prompt-file") + 1];
    if (!fs.readFileSync(prompt, "utf8").includes("od/no-swallowed-catch")) process.exit(1);
    if (fs.readdirSync(".").length || args.includes("--system-prompt") ||
      args[args.indexOf("--tools") + 1] !== "" || args.join(" ").length >= 8191) process.exit(2);
    if (process.platform !== "win32" && (fs.statSync(prompt).mode & 0o077)) process.exit(3);
  `);
  await expect(runReviewer(scratch, [], 5000)).resolves.toEqual([]);
});

const reviewerTimeout = 1800;

async function windowsReviewerPid(signal: AbortSignal): Promise<number> {
  // The direct child is cmd.exe. Trigger the batch timer only once its descendant exists.
  stub(`
    fs.writeFileSync("pid.tmp", String(process.pid));
    fs.renameSync("pid.tmp", "pid");
    setInterval(() => {}, 1000);
  `);
  const file = path.join(scratch, "work/pid");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const review = runReviewer(scratch, [], reviewerTimeout);
  try {
    while (!existsSync(file)) {
      const result = await Promise.race([review, delay(10, undefined, { signal })]);
      if (result) throw new Error("Reviewer exited before publishing its PID");
    }
    return Number(readFileSync(file, "utf8"));
  } finally {
    vi.advanceTimersByTime(reviewerTimeout);
    vi.useRealTimers();
    await expect(review).rejects.toThrow("Reviewer timed out");
  }
}

async function directReviewerPid(): Promise<number> {
  // execFile can kill the reviewer before it runs any JS. Observe the real kill in the parent.
  stub("setInterval(() => {}, 1000);");
  const kill = vi.spyOn(ChildProcess.prototype, "kill");
  try {
    await expect(runReviewer(scratch, [], reviewerTimeout)).rejects.toThrow("Reviewer timed out");
    const [child] = kill.mock.contexts;
    if (!(child instanceof ChildProcess) || !child.pid) throw new Error("Missing reviewer PID");
    expect(child.signalCode).toBe("SIGKILL");
    return child.pid;
  } finally {
    kill.mockRestore();
  }
}

it("terminates a stalled reviewer, including the process launched by a Windows shim", async ({
  signal,
}) => {
  const pid =
    process.platform === "win32" ? await windowsReviewerPid(signal) : await directReviewerPid();
  expect(pid).toBeGreaterThan(0);
  expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
});

it("passes only a selected provider's routing and credentials", async () => {
  vi.stubEnv("CLAUDE_CODE_USE_FOUNDRY", "1");
  vi.stubEnv("ANTHROPIC_FOUNDRY_RESOURCE", "fixture");
  vi.stubEnv("ANTHROPIC_FOUNDRY_API_KEY", "fixture");
  vi.stubEnv("CLAUDE_CODE_USE_BEDROCK", "0");
  vi.stubEnv("AWS_BEARER_TOKEN_BEDROCK", "fixture");
  stub(`
    if (process.env.ANTHROPIC_FOUNDRY_API_KEY !== "fixture" || process.env.ANTHROPIC_FOUNDRY_RESOURCE !== "fixture" ||
      process.env.CLAUDE_CODE_USE_FOUNDRY !== "1" || "AWS_BEARER_TOKEN_BEDROCK" in process.env) process.exit(1);
  `);
  await expect(runReviewer(scratch, [], 5000)).resolves.toEqual([]);
});
it.each(["\r", "\u2028", "\u2029"])(
  "checks finding locations against LF-delimited hunk headers (%j)",
  async (separator) => {
    const patch = {
      path: "check.ts",
      view: "worktree" as const,
      diff: "@@ -1 +1 @@\n-old\n+label" + separator + "@@ -7 +7 @@\n",
    };
    stub("", '[{path: patches[0].path, line: 7, reason: "Check the location."}]');
    await expect(runReviewer(scratch, [patch], 5000)).rejects.toThrow("invalid verdict");
  },
);

it.each([
  ["check\x1b[31m.ts", "Verify this."],
  ["check.ts", "a".repeat(401)],
  ["check.ts", "control\u0085text"],
  ["check.ts", "override\u202etext"],
  ["check.ts", "line\u2028break"],
])("rejects unsafe finding text (case %#)", async (file, reason) => {
  const patch = { path: file, view: "worktree" as const, diff: "@@ -1 +1 @@\n-old\n+new" };
  stub("", JSON.stringify([{ path: file, line: 1, reason }]));
  await expect(runReviewer(scratch, [patch], 5000)).rejects.toThrow("invalid verdict");
});

it("detects .then rejection handlers by top-level comma in linear time", () => {
  expect(thenWithRejectionHandler("load().then((v) => v, () => null);")).toBe(true);
  expect(thenWithRejectionHandler("load().then(ok, fallback);")).toBe(true);
  expect(thenWithRejectionHandler("load().then(({ a, b }) => a);")).toBe(false);
  expect(thenWithRejectionHandler("load().then(ok);")).toBe(false);
  const started = performance.now();
  expect(thenWithRejectionHandler(".then(".repeat(30_000))).toBe(false);
  expect(performance.now() - started).toBeLessThan(500);
});
