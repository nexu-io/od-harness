import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { childEnv, verifyThrottleEnv } from "../../src/cli/child-env.ts";
import * as codexHooks from "../../src/cli/codex-hooks.ts";
import { runDoctor } from "../../src/cli/doctor.ts";
import { acquireVerifySlot, verifySlotCapacity } from "../../src/cli/verify-slot.ts";
import { createRepo } from "./repo.ts";

const cli = fileURLToPath(new URL("../../src/cli/index.ts", import.meta.url));
const slotModule = new URL("../../src/cli/verify-slot.ts", import.meta.url).href;
const runFile = promisify(execFile);
const throttleKeys = [
  "GOMAXPROCS",
  "RAYON_NUM_THREADS",
  "UV_THREADPOOL_SIZE",
  "VITEST_MAX_WORKERS",
  "PNPM_WORKSPACE_CONCURRENCY",
];
let dir: string;
let slots: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "od-harness-verify-test-"));
  slots = path.join(dir, "slots");
  vi.stubEnv("CI", "false");
  vi.stubEnv("GITHUB_ACTIONS", "0");
  vi.stubEnv("OD_HARNESS_NO_SLOT", undefined);
  vi.stubEnv("OD_HARNESS_SLOT_DIR", slots);
  vi.stubEnv("OD_HARNESS_VERIFY_SLOTS", "2");
  for (const key of throttleKeys) vi.stubEnv(key, undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { force: true, recursive: true });
});

function workerArgs(script: string, ...args: string[]): string[] {
  return [
    "--input-type=module",
    "--eval",
    `import { acquireVerifySlot } from ${JSON.stringify(slotModule)};
import { setTimeout as delay } from "node:timers/promises";
${script}`,
    ...args,
  ];
}

function runVerify(cwd: string, ...args: string[]) {
  return spawnSync(
    process.execPath,
    [cli, "verify", "--base", args.includes("--ci") ? "HEAD^" : "HEAD", "--json", ...args],
    {
      cwd,
      env: childEnv({}),
      encoding: "utf8",
      timeout: 10_000,
    },
  );
}

it("uses a minimum of two slots and one per four CPUs above it", () => {
  expect([1, 8, 11, 15, 32].map((ncpu) => verifySlotCapacity(ncpu))).toEqual([2, 2, 2, 3, 8]);
  expect(verifySlotCapacity(15, "1")).toBe(1);
  expect(verifySlotCapacity(15, "5")).toBe(5);
  for (const value of ["", "0", "-1", "2.5", "invalid"]) {
    expect(verifySlotCapacity(15, value)).toBe(3);
  }
});

it.each([undefined, " \t "])(
  "uses the default slot directory with override %j",
  async (directory) => {
    vi.stubEnv(process.platform === "win32" ? "TEMP" : "TMPDIR", dir);
    vi.stubEnv("OD_HARNESS_SLOT_DIR", directory);
    await runFile(
      process.execPath,
      workerArgs(`const slot = await acquireVerifySlot({ mode: "default" }); slot.release();`),
      { cwd: dir, env: childEnv({}), timeout: 10_000 },
    );
    const name =
      typeof process.getuid === "function"
        ? `od-harness-verify-slots-${process.getuid()}`
        : "od-harness-verify-slots";
    expect(readdirSync(dir)).toEqual([name]);
  },
);

it("reports live occupancy and removes its signal listeners after the final release", async () => {
  const intListeners = process.listenerCount("SIGINT");
  const termListeners = process.listenerCount("SIGTERM");
  const first = await acquireVerifySlot({ mode: "default" });
  const second = await acquireVerifySlot({ mode: "ci" });
  try {
    expect(first).toMatchObject({ slotIndex: 0, activeSlots: 2, maxSlots: 2 });
    expect(second).toMatchObject({ slotIndex: 1, activeSlots: 2, maxSlots: 2 });
    expect(process.listenerCount("SIGINT")).toBe(intListeners + 1);
    expect(process.listenerCount("SIGTERM")).toBe(termListeners + 1);
    first?.release();
    first?.release();
    expect(second?.activeSlots).toBe(1);
  } finally {
    first?.release();
    second?.release();
  }
  expect(readdirSync(slots)).toEqual([]);
  expect(process.listenerCount("SIGINT")).toBe(intListeners);
  expect(process.listenerCount("SIGTERM")).toBe(termListeners);
});

it("reports one active slot if the slot directory disappears", async () => {
  const lease = await acquireVerifySlot({ mode: "default" });
  try {
    rmSync(slots, { recursive: true });
    expect(lease?.activeSlots).toBe(1);
  } finally {
    lease?.release();
  }
});

it("reclaims a dead owner's slot with a one-slot override", async () => {
  vi.stubEnv("OD_HARNESS_VERIFY_SLOTS", "1");
  const dead = await runFile(
    process.execPath,
    workerArgs(`await acquireVerifySlot({ mode: "default" }); console.log(process.pid);`),
    { env: childEnv({}), timeout: 10_000 },
  );
  const directory = path.join(slots, "slot-0");
  const [deadOwner] = readdirSync(directory);
  expect(JSON.parse(readFileSync(path.join(directory, deadOwner ?? ""), "utf8"))).toEqual({
    pid: Number(dead.stdout),
    startedAt: expect.any(Number),
  });
  const lease = await acquireVerifySlot({ mode: "default" });
  try {
    expect(lease).toMatchObject({ slotIndex: 0, activeSlots: 1, maxSlots: 1 });
    expect(readdirSync(directory)).toHaveLength(1);
    expect(readdirSync(directory)).not.toContain(deadOwner);
  } finally {
    lease?.release();
  }
  expect(readdirSync(slots)).toEqual([]);
});

it("admits four competing processes two at a time while recovering dead owners", async () => {
  const options = { env: childEnv({}), timeout: 10_000 };
  await runFile(
    process.execPath,
    workerArgs(`await acquireVerifySlot({ mode: "default" });
await acquireVerifySlot({ mode: "default" });`),
    options,
  );
  const log = path.join(dir, "events");
  const args = workerArgs(
    `import { appendFileSync, readFileSync } from "node:fs";
const log = process.argv[1];
const slot = await acquireVerifySlot({ mode: "default" });
const id = process.pid + " " + slot.slotIndex;
try {
  appendFileSync(log, "start " + id + "\\n");
  while (readFileSync(log, "utf8").split("start ").length < 3) await delay(20);
  await delay(100);
} finally {
  appendFileSync(log, "end " + id + "\\n");
  slot.release();
}`,
    log,
  );
  const workers = await Promise.allSettled(
    Array.from({ length: 4 }, () => runFile(process.execPath, args, options)),
  );
  for (const worker of workers) if (worker.status === "rejected") throw worker.reason;

  const events = readFileSync(log, "utf8").trim().split("\n");
  const active = new Map<string, string>();
  let peak = 0;
  expect(events).toHaveLength(8);
  for (const event of events) {
    const [action, pid = "", index = ""] = event.split(" ");
    if (action === "start") {
      expect([...active.values()]).not.toContain(index);
      active.set(pid, index);
      peak = Math.max(peak, active.size);
    } else {
      expect(active.get(pid)).toBe(index);
      active.delete(pid);
    }
  }
  expect(peak).toBe(2);
  expect(active.size).toBe(0);
  expect(readdirSync(slots)).toEqual([]);
});

it.skipIf(process.platform === "win32").each(["SIGINT", "SIGTERM"])(
  "cleans up the lock when its owner receives %s",
  (signal) => {
    const result = spawnSync(
      process.execPath,
      workerArgs(`await acquireVerifySlot({ mode: "default" });
process.kill(process.pid, ${JSON.stringify(signal)});
await delay(5_000);`),
      { env: childEnv({}), encoding: "utf8", timeout: 10_000 },
    );
    expect(result.signal, result.stderr).toBe(signal);
    expect(readdirSync(slots)).toEqual([]);
  },
);

it.each([
  { name: "CI", args: [], env: { CI: "1" } },
  { name: "GITHUB_ACTIONS", args: ["--ci"], env: { GITHUB_ACTIONS: "true" } },
  { name: "OD_HARNESS_NO_SLOT", args: [], env: { OD_HARNESS_NO_SLOT: "1" } },
  { name: "--no-slot", args: ["--no-slot"], env: {} },
  { name: "--quick", args: ["--quick"], env: {} },
])("bypasses the slot directory with $name", ({ args, env }) => {
  const repo = createRepo();
  try {
    repo.write(".harness/config.json", '{"verify":{"lint":false,"size":false,"ratchet":false}}');
    repo.commit();
    repo.commit("CI head");
    writeFileSync(slots, "Slot directory must not be opened");
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const result = runVerify(repo.dir, ...args);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, exitCode: 0 });
  } finally {
    repo.cleanup();
  }
});

it("passes the nested verify bypass to child commands while holding the only slot", () => {
  vi.stubEnv("OD_HARNESS_VERIFY_SLOTS", "1");
  const repo = createRepo();
  try {
    const run = 'test "$OD_HARNESS_NO_SLOT" = 1 && test -d "$OD_HARNESS_SLOT_DIR/slot-0"';
    repo.write(
      ".harness/config.json",
      JSON.stringify({
        verify: {
          lint: false,
          size: false,
          ratchet: false,
          extra: [{ id: "slot", run }],
          evidence: [
            {
              id: "slot.txt",
              kind: "test",
              paths: ["slot-input"],
              run: run + ' && echo yes > "$OD_HARNESS_EVIDENCE_FILE"',
            },
          ],
        },
      }),
    );
    repo.commit();
    repo.write("slot-input", "1");
    const result = runVerify(repo.dir, "--evidence");
    expect(result.status, result.stderr || result.stdout).toBe(0);
    expect(result.stdout).toContain("evidence/slot.txt");
  } finally {
    repo.cleanup();
  }
});

it("supplies worker defaults only for multiple slots and preserves caller overrides", () => {
  expect(verifyThrottleEnv(0, 15)).toEqual({});
  expect(verifyThrottleEnv(1, 15)).toEqual({});
  expect(verifyThrottleEnv(2, 15)).toEqual({
    GOMAXPROCS: "7",
    RAYON_NUM_THREADS: "7",
    UV_THREADPOOL_SIZE: "7",
    VITEST_MAX_WORKERS: "4",
    PNPM_WORKSPACE_CONCURRENCY: "3",
  });
  vi.stubEnv("GOMAXPROCS", "8");
  vi.stubEnv("VITEST_MAX_WORKERS", "");
  expect(verifyThrottleEnv(8, 4)).toEqual({
    RAYON_NUM_THREADS: "2",
    UV_THREADPOOL_SIZE: "2",
    PNPM_WORKSPACE_CONCURRENCY: "2",
  });
});

it("passes the current thread budget to real verify children and releases after a failed check", async () => {
  const repo = createRepo();
  const held = await acquireVerifySlot({ mode: "default" });
  try {
    const run = 'printf "%s\\n" "$GOMAXPROCS" "${RAYON_NUM_THREADS-unset}" > budget; exit 1';
    repo.write(".gitignore", "budget\n");
    repo.write(
      ".harness/config.json",
      JSON.stringify({
        verify: { lint: false, size: false, ratchet: false, extra: [{ id: "budget", run }] },
      }),
    );
    repo.commit();
    repo.commit("CI head");
    vi.stubEnv("GOMAXPROCS", "99");
    const overlap = runVerify(repo.dir, "--ci");
    expect(overlap.status, overlap.stderr).toBe(1);
    expect(JSON.parse(overlap.stdout)).toMatchObject({ ok: false, exitCode: 1 });
    const perSlot = Math.max(2, Math.floor(availableParallelism() / 2));
    expect(readFileSync(path.join(repo.dir, "budget"), "utf8")).toBe(`99\n${perSlot}\n`);
    expect(held?.activeSlots).toBe(1);
    held?.release();

    const solo = runVerify(repo.dir);
    expect(solo.status, solo.stderr).toBe(1);
    expect(readFileSync(path.join(repo.dir, "budget"), "utf8")).toBe("99\nunset\n");
    expect(readdirSync(slots)).toEqual([]);
  } finally {
    held?.release();
    repo.cleanup();
  }
});

it.each(["missing", "worktree", "parent", "non-macOS"])(
  "keeps the doctor Spotlight advice non-blocking with marker state %s",
  async (marker) => {
    const repo = createRepo();
    try {
      vi.spyOn(codexHooks, "checkCodexTrust").mockResolvedValue([]);
      const name = "@opendesignai/harness";
      const version = "0.2.0-alpha.0";
      repo.write("package.json", JSON.stringify({ devDependencies: { [name]: version } }));
      repo.commit();
      const root = path.join(repo.dir, "linked");
      repo.git("worktree", "add", "--detach", root);
      repo.write(`linked/node_modules/${name}/package.json`, JSON.stringify({ name, version }));
      const parentMarker = path.join(repo.dir, ".metadata_never_index");
      const rootMarker = path.join(root, ".metadata_never_index");
      if (marker === "parent") writeFileSync(parentMarker, "");
      if (marker === "worktree") writeFileSync(rootMarker, "");

      const result = await runDoctor(root, marker === "non-macOS" ? "linux" : "darwin");
      expect(result).toMatchObject({ ok: true, errors: [] });
      const advice = result.notes.filter((note) => note.includes("Spotlight"));
      if (marker === "missing") {
        expect(advice).toEqual([expect.stringContaining(`touch ${parentMarker}`)]);
        expect(existsSync(parentMarker)).toBe(false);
        expect(existsSync(rootMarker)).toBe(false);
      } else {
        expect(advice).toEqual([]);
      }
    } finally {
      repo.cleanup();
    }
  },
);

it("applies the active verify thread budget to isolated slack counts", async () => {
  const repo = createRepo();
  const held = await acquireVerifySlot({ mode: "default" });
  try {
    repo.write("oxlint-suppressions.json", '{"legacy.ts":{"no-debugger":{"count":1}}}');
    repo.write("node_modules/oxlint/package.json", '{"name":"oxlint"}');
    repo.write(".harness/config.json", '{"verify":{"ratchet":false,"size":false}}');
    repo.write(
      "node_modules/oxlint/bin/oxlint",
      `if (process.argv.includes("--prune-suppressions")) {
        if (process.env.RAYON_NUM_THREADS !== "${Math.max(2, Math.floor(availableParallelism() / 2))}") process.exit(2);
        require("node:fs").writeFileSync("oxlint-suppressions.json", "{}");
      } else {
        console.log(JSON.stringify({diagnostics: [{
          filename: "", labels: [], message: "There are suppressions that do not occur anymore.",
          help: "Run \`oxlint --prune-suppressions\` to remove unused suppressions."
        }]}));
        process.exit(1);
      }`,
    );
    repo.commit();
    repo.commit("CI head");
    const result = runVerify(repo.dir, "--ci");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("1 unused suppression.");
  } finally {
    held?.release();
    repo.cleanup();
  }
});
