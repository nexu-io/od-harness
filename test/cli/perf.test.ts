import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, symlinkSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { runPerf } from "../../src/cli/perf.ts";
import { childEnv } from "../../src/cli/child-env.ts";
import {
  baseline,
  compare,
  describeFinding,
  medians,
  type Sample,
} from "../../src/perf/compare.ts";
import { importSample, vitestMetrics } from "../../src/perf/import.ts";
import { repo } from "./repo-fixture.ts";
import { cli, config } from "./verify-fixture.ts";

function samples(id: string, ...values: number[]): Sample[] {
  return values.map((ms, i) => ({
    run: "run" + i,
    profile: "local",
    source: "head",
    load: "normal",
    metrics: { [id]: ms },
  }));
}

it.each([
  ["command/build", 12000, 15000, 1],
  ["command/build", 12001, 15001, 0],
  ["command/build", 10000, 12999, 0],
  ["command/build", 10000, 13000, 1],
  ["ci/x", 30000, 39999, 0],
  ["ci/x", 30000, 40000, 1],
  ["file/t", 0, 15000, 0],
  ["file/t", 0, 15001, 1],
  ["file/t", 9000, 16000, 1],
] as const)(
  "applies budget, ratio and minimum delta to %s from %i to %i",
  (id, before, after, n) => {
    const data = baseline(samples(id, before, before, before));
    const found = compare(samples(id, after), data);
    expect(found).toHaveLength(n);
    for (const item of found) expect(describeFinding(item)).toContain("provisional");
  },
);

it("ignores outliers, invalid measurements, duplicate runs, small baselines and different environments", () => {
  const id = "verify/ci/total";
  const base = samples(id, 10000, 10000, 200000);
  expect(compare(samples(id, 10001, 11000, 90000), baseline(base))).toEqual([]);
  expect(compare(samples(id, 20000), baseline([...base.slice(0, 2), ...base.slice(0, 2)]))).toEqual(
    [],
  );
  expect(
    compare(samples(id, 20000), baseline(base.map((s) => ({ ...s, profile: "other" })))),
  ).toEqual([]);
  expect(medians(samples(id, -3, 0, Infinity, NaN, 5000))).toEqual([{ id, count: 1, ms: 5000 }]);
  const slow = compare(samples(id, 17000, 18000, 19000), baseline(base));
  expect(slow).toEqual([{ id, ms: 18000, previous: 10000, count: 3, budget: false, busy: false }]);
});

it("keeps only attributable passing file spans and does not sum parallel tests", () => {
  const test = { name: "/work/t.ts", status: "passed", startTime: 50, endTime: 55.5 };
  const data = {
    success: true,
    testResults: [
      test,
      { ...test, name: "/else/t.ts" },
      { ...test, name: "C:/else/t.ts" },
      { ...test, name: "/work/failed.ts", status: "failed" },
      { ...test, name: "/work/a.ts", endTime: null },
      { ...test, name: "/work/b.ts", endTime: 45 },
      { ...test, name: "\n::warning::x" },
    ],
  };
  expect(vitestMetrics(data, "/work")).toEqual({ "file/t.ts": 5.5 });
  expect(vitestMetrics({ ...data, testResults: [test, test, test] }, "/work")).toEqual({});
  expect(vitestMetrics({ ...data, success: false }, "/work")).toEqual({});
  expect(
    vitestMetrics({ ...data, testResults: [{ ...test, name: "C:\\work\\test.ts" }] }, "C:\\work"),
  ).toEqual({ "file/test.ts": 5.5 });
});

it("imports only completed successful GitHub runs by event, workflow, attempt, job and step", () => {
  const startedAt = "2026-01-01T00:00:00Z";
  const job = {
    name: "test",
    startedAt,
    completedAt: "2026-01-01T00:00:21Z",
    conclusion: "success",
  };
  const data = {
    startedAt,
    updatedAt: "2026-01-01T00:00:29Z",
    event: "push",
    databaseId: 3,
    workflowDatabaseId: 4,
    attempt: 2,
    conclusion: "success",
    jobs: [
      {
        ...job,
        steps: [
          { ...job, number: 1 },
          { ...job, number: 2, conclusion: "skipped" },
        ],
      },
      { ...job, name: "build", conclusion: "cancelled" },
    ],
  };
  const read = (d: typeof data) => importSample(JSON.stringify(d), repo.dir, "runner", "");
  expect(read(data)).toMatchObject({
    run: "3-2",
    metrics: {
      "ci/4/push/workflow": 29000,
      "ci/4/push/job/test": 21000,
      "ci/4/push/job/test/step/1-test": 21000,
      "ci/4/push/runner-total": 21000,
    },
  });
  expect(Object.keys(read(data)?.metrics ?? {})).toHaveLength(4);
  const dots = { ...job, name: "(Wait...)" };
  const other = read({ ...data, jobs: [{ ...dots, steps: [{ ...dots, number: 1 }] }] });
  expect(Object.keys(other?.metrics ?? {})).toHaveLength(4);
  expect(read({ ...data, jobs: [dots, dots] })).toBeUndefined();
  expect(read({ ...data, conclusion: "failure" })).toBeUndefined();
  expect(read({ ...data, jobs: [job, job] })).toBeUndefined();
});

function invoke(args: string[], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: repo.dir,
    encoding: "utf8",
    env: childEnv(env),
  });
}

it("uses the committed base even if the working tree has different numbers", () => {
  const id = "command/lint";
  repo.write(
    ".harness/perf-baseline.json",
    JSON.stringify(baseline(samples(id, 10000, 10000, 10000))),
  );
  const base = repo.commit();
  repo.write(".harness/perf-baseline.json", "{}");
  repo.write("single.json", JSON.stringify({ ...samples(id, 17000)[0], success: true }));
  repo.write("broken.json", "not json");
  const result = invoke(["perf", "report", "--base", base, "broken.json", "single.json"], {
    GITHUB_ACTIONS: "true",
    GITHUB_STEP_SUMMARY: path.join(repo.dir, "summary"),
  });
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("command/lint 17.00s vs 10.00s");
  expect(readFileSync(path.join(repo.dir, "summary"), "utf8")).toContain("independent steps");
  expect(result.stderr).toContain("ignored");
});

it("preserves the exit status, does not record failures or overwrite existing files", () => {
  const args = [
    "perf",
    "run",
    "check",
    "--profile",
    "linux",
    "--out",
    "sample.json",
    "--",
    process.execPath,
    "-e",
  ];
  expect(invoke([...args, "process.exit(37)"]).status).toBe(37);
  const file = path.join(repo.dir, "sample.json");
  expect(existsSync(file)).toBe(false);
  const success = invoke([...args, 'console.log("original")']);
  expect(success.status).toBe(0);
  expect(success.stdout).toContain("original");
  const original = readFileSync(file, "utf8");
  expect(JSON.parse(original)).toMatchObject({
    success: true,
    metrics: { "command/check": expect.any(Number) },
  });
  expect(invoke([...args, "process.exit(0)"]).status).toBe(0);
  expect(readFileSync(file, "utf8")).toBe(original);
});

it("keeps verify JSON intact and writes successful non-skipped timings separately", () => {
  config({
    lint: false,
    ratchet: false,
    size: false,
    extra: [{ id: "test", run: "node --version", when: "always" }],
  });
  repo.commit();
  repo.commit("CI head");
  const args = ["verify", "--ci", "--base", "HEAD^", "--json"];
  const file = path.join(repo.dir, "verify.json");
  const plain = invoke(args);
  expect(existsSync(file)).toBe(false);
  const timed = invoke(args, { OD_HARNESS_PERF_PROFILE: "linux", OD_HARNESS_PERF_OUTPUT: file });
  expect(timed.status, timed.stderr).toBe(0);
  expect(timed.stderr).toBe("");
  const data = JSON.parse(timed.stdout);
  expect(Object.keys(data)).toEqual(Object.keys(JSON.parse(plain.stdout)));
  expect(JSON.parse(readFileSync(file, "utf8")).metrics).toEqual(
    Object.fromEntries([
      ["verify/ci/total", data.durationMs],
      ...data.checks.map((c: { id: string; durationMs: number }) => [
        "verify/ci/" + c.id,
        c.durationMs,
      ]),
    ]),
  );
});

const group = (ms: number) =>
  samples("file/case", ms, ms, ms).map((s) => ({
    ...s,
    metrics: Object.fromEntries(Array.from({ length: 12 }, (_, i) => ["file/case" + i, ms])),
  }));

it("discounts a broad load spike only for provisional file comparisons", () => {
  const ref = baseline(group(4000));
  const current = group(8000);
  expect(compare(current.slice(0, 1), ref)).toEqual([]);
  expect(compare(current, ref)).toHaveLength(12);
  expect(compare(group(16000).slice(0, 1), ref)).toHaveLength(12);
  const isolated = current.map((s) => ({ ...s, metrics: { ...s.metrics, "file/case2": 14500 } }));
  expect(compare(isolated.slice(0, 1), ref).map((f) => f.id)).toEqual(["file/case2"]);
});

it("emits one JSON array for invalid and incompatible samples", () => {
  repo.write("invalid.json", "{");
  const args = ["perf", "report", "--json"];
  expect(invoke([...args, "invalid.json"]).stdout).toBe("[]\n");
  for (const profile of ["warm", "cold"])
    repo.write(
      profile + ".json",
      JSON.stringify({ ...samples("command/check", 10000)[0], profile, success: true }),
    );
  expect(invoke([...args, "warm.json", "cold.json"]).stdout).toBe("[]\n");
});

it("imports a fresh Vitest result from the physical path of a linked checkout", async () => {
  const linked = path.join(repo.dir, "linked");
  symlinkSync(repo.dir, linked, "junction");
  const script =
    'require("node:fs").writeFileSync("test.json",JSON.stringify({success:true,testResults:[{name:process.cwd()+"/test.ts",status:"passed",startTime:10,endTime:110}]}))';
  const status = await runPerf(
    [
      "run",
      "test",
      "--profile",
      "warm",
      "--out",
      "sample.json",
      "--vitest",
      "test.json",
      "--",
      process.execPath,
      "-e",
      script,
    ],
    linked,
  );
  expect(status).toBe(0);
  const sample = JSON.parse(readFileSync(path.join(repo.dir, "sample.json"), "utf8"));
  expect(sample.metrics["file/test.ts"]).toBe(100);
});

it.skipIf(process.platform === "win32")(
  "propagates a signal exit without recording a success",
  () => {
    const result = invoke([
      "perf",
      "run",
      "test",
      "--",
      process.execPath,
      "-e",
      'process.kill(process.pid,"SIGTERM")',
    ]);
    expect(result.status).toBe(143);
    expect(result.stdout).toBe("");
  },
);

it("generates a reference from three successful scheduler inputs including stdin", () => {
  const [a, b, c] = samples("command/build", 5000, 6200, 7000);
  repo.write("first.json", JSON.stringify({ ...a, success: true }));
  repo.write("second.json", JSON.stringify({ ...b, success: true }));
  const output = spawnSync(
    process.execPath,
    [cli, "perf", "baseline", "first.json", "second.json", "-"],
    {
      cwd: repo.dir,
      encoding: "utf8",
      input: JSON.stringify({ ...c, success: true }),
    },
  );
  expect(output.status, output.stderr).toBe(0);
  expect(JSON.parse(output.stdout).groups[0].metrics).toEqual([
    { id: "command/build", ms: 6200, count: 3 },
  ]);
});
