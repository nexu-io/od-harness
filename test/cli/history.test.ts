import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import { analyze, runs, type Attempt } from "../../src/history/evidence.ts";
import { collect } from "../../src/history/actions.ts";
import { cache, hintsFor, known } from "../../src/history/known.ts";
import { historyReport, render } from "../../src/history/report.ts";
import { childEnv } from "../../src/cli/child-env.ts";
import { repo } from "./repo-fixture.ts";
import { cli, config, run } from "./verify-fixture.ts";

const sha = "a".repeat(40);
const workflow = {
  id: 11,
  head_sha: sha,
  workflow_id: 22,
  run_attempt: 2,
  path: ".github/workflows/ci.yml",
  head_branch: "main",
  event: "push",
  status: "completed",
};
const file = "test/my.test.ts";
const c = { file, id: "private identifier", status: "failed" };
function attempt(n: number, status: string, profile = "linux"): Attempt {
  return {
    attempt: n,
    jobs: { jobs: [] },
    cases: { attempt: n, sha, profile, cases: [{ ...c, status }] },
  };
}
function jobs(n: number, conclusion: string, step: string) {
  return {
    jobs: [
      {
        name: "private job",
        head_sha: sha,
        run_id: 11,
        run_attempt: n,
        conclusion,
        steps: [
          { number: 4, name: "typecheck", conclusion: "failure" },
          { number: 2, name: step, conclusion: "failure" },
        ],
      },
    ],
  };
}

it.each(["passed", "failed"])("reports duplicate IDs even when both cases %s", (status) => {
  const item = { ...c, status };
  const repeated = {
    ...attempt(2, status),
    cases: { attempt: 2, profile: "linux", sha, cases: [item, item] },
  };
  expect(analyze(workflow, [repeated])).toMatchObject([{ kind: "ambiguous", file, attempt: 2 }]);
});

it("requires opposing observed statuses and a comparable report for a case", () => {
  const a = attempt(1, "failed");
  const b = attempt(2, "passed");
  expect(analyze(workflow, [b, a])).toMatchObject([{ kind: "flaky", file, attempt: 1 }]);
  expect(analyze(workflow, [a, attempt(2, "skipped")])).toEqual([]);
  expect(analyze(workflow, [a, attempt(2, "passed", "windows")])).toEqual([]);
  expect(
    analyze(workflow, [
      a,
      {
        ...b,
        cases: {
          sha: "b".repeat(40),
          attempt: 2,
          profile: "linux",
          cases: [{ ...c, status: "passed" }],
        },
      },
    ]),
  ).toEqual([]);
  const duplicates = { ...a, cases: { attempt: 1, profile: "linux", sha, cases: [c, c] } };
  expect(analyze(workflow, [duplicates, b])).toMatchObject([{ kind: "ambiguous", file }]);
  expect(
    analyze(workflow, [
      {
        attempt: 1,
        jobs: undefined,
        cases: {
          attempt: 1,
          sha,
          profile: "linux",
          cases: [{ file, id: "unique", outcomes: ["failed", "passed"] }],
        },
      },
    ]),
  ).toMatchObject([{ kind: "flaky" }]);
});

it.each([
  ["typecheck", "code"],
  ["test fixture teardown", "test"],
  ["Set up job", "environment"],
  ["External service health check", "external"],
  ["Run pnpm test", "unknown"],
])("uses the earliest failed step for %s without inferring a flaky case", (step, kind) => {
  const a = { attempt: 1, jobs: jobs(1, "failure", step!) };
  const b = { attempt: 2, jobs: jobs(2, "success", step!) };
  expect(analyze(workflow, [a, b])).toMatchObject([{ kind, step: 2, recovered: true }]);
  expect(
    analyze(workflow, [a, { attempt: 2, jobs: jobs(2, "cancelled", step!) }])[0]?.recovered,
  ).toBe(false);
  expect(
    analyze(workflow, [a, { attempt: 2, jobs: jobs(1, "success", step!) }])[0]?.recovered,
  ).toBe(false);
});

it("does not call a pull request fix commit flaky, while same-SHA reruns remain visible", () => {
  const pr = { ...workflow, event: "pull_request", head_branch: "feature" };
  const oldSha = "b".repeat(40);
  const failed = {
    attempt: 1,
    head_sha: oldSha,
    jobs: {
      jobs: [
        {
          name: "build",
          run_id: pr.id,
          run_attempt: 1,
          head_sha: oldSha,
          conclusion: "failure",
          steps: [{ number: 3, name: "compile", conclusion: "failure" }],
        },
      ],
    },
  };
  const passed = {
    attempt: 2,
    head_sha: pr.head_sha,
    jobs: {
      jobs: [
        {
          name: "build",
          run_id: pr.id,
          run_attempt: 2,
          head_sha: pr.head_sha,
          conclusion: "success",
        },
      ],
    },
  };
  expect(analyze(pr, [failed, passed])).toEqual([]);
  expect(
    analyze(pr, [
      {
        ...failed,
        head_sha: pr.head_sha,
        jobs: { jobs: [{ ...failed.jobs.jobs[0], head_sha: pr.head_sha }] },
      },
      passed,
    ]),
  ).toMatchObject([{ jobName: "build", recovered: true }]);
});

it("keeps a default-branch failure-to-success flip visible across commits", () => {
  const newer = "c".repeat(40);
  const main = { ...workflow, head_sha: newer, event: "push", head_branch: "main" };
  expect(
    analyze(main, [
      {
        attempt: 1,
        jobs: {
          jobs: [{ ...jobs(1, "failure", "compile").jobs[0], head_sha: sha }],
        },
      },
      {
        attempt: 2,
        jobs: {
          jobs: [{ ...jobs(2, "success", "compile").jobs[0], head_sha: newer }],
        },
      },
    ]),
  ).toMatchObject([{ recovered: true }]);
});

it("renders resolved job names and identifies unavailable names", () => {
  const resolved = analyze(workflow, [
    {
      attempt: 1,
      jobs: {
        jobs: [
          {
            ...jobs(1, "failure", "compile").jobs[0],
            name: "unit tests",
            id: 42,
            html_url: "https://github.com/a/b/actions/runs/11/job/42",
          },
        ],
      },
    },
  ])[0]!;
  expect(render(repo.dir, { repo: "a/b", findings: [resolved], partial: false })).toContain(
    "unit tests failed",
  );
  const fallback = analyze(workflow, [
    {
      attempt: 1,
      jobs: {
        jobs: [
          {
            ...jobs(1, "failure", "compile").jobs[0],
            name: undefined,
            id: 43,
            html_url: "https://github.com/a/b/actions/runs/11/job/43",
          },
        ],
      },
    },
  ])[0]!;
  expect(render(repo.dir, { repo: "a/b", findings: [fallback], partial: false })).toContain(
    "unknown job (job id 43 https://github.com/a/b/actions/runs/11/job/43) failed",
  );
});

it("encodes workflow commands and line breaks in job names", () => {
  const evil = "evil\n::add-mask::SECRET\n::set-output name=pwned::yes";
  const finding = analyze(workflow, [
    {
      attempt: 1,
      jobs: {
        jobs: [
          {
            ...jobs(1, "failure", "compile").jobs[0],
            name: evil,
            id: 44,
          },
        ],
      },
    },
  ])[0]!;
  const output = render(repo.dir, { repo: "a/b", findings: [finding], partial: false });
  expect(output).toContain(
    "evil%0A%3A%3Aadd-mask%3A%3ASECRET%0A%3A%3Aset-output name=pwned%3A%3Ayes failed",
  );
  expect(output).not.toContain(evil);
  expect(output.split("\n").some((line) => line.startsWith("::"))).toBe(false);
});

function duplicateJobs(attemptNumber: number, ids: number[], conclusions: string[]) {
  return {
    attempt: attemptNumber,
    jobs: {
      jobs: ids.map((id, index) => ({
        name: "matrix-test",
        id,
        run_id: workflow.id,
        run_attempt: attemptNumber,
        head_sha: sha,
        conclusion: conclusions[index],
        ...(conclusions[index] === "failure" && {
          steps: [{ number: 1, name: "compile", conclusion: "failure" }],
        }),
      })),
    },
  };
}

it("keeps duplicate named jobs without pairing them across attempts", () => {
  const findings = analyze(workflow, [
    duplicateJobs(1, [201, 202], ["failure", "success"]),
    duplicateJobs(2, [301, 302], ["success", "success"]),
  ]);
  expect(findings).toMatchObject([{ jobName: "matrix-test", jobId: 201, recovered: false }]);
});

it.each([
  [
    "swaps job order",
    duplicateJobs(1, [201, 202], ["failure", "success"]),
    duplicateJobs(2, [301, 302], ["success", "failure"]),
    [201, 302],
  ],
  [
    "inserts a job at the front",
    duplicateJobs(1, [201, 202], ["failure", "success"]),
    duplicateJobs(2, [299, 301, 302], ["success", "success", "failure"]),
    [201, 302],
  ],
])("keeps duplicate failures when the API %s", (_label, first, second, ids) => {
  const findings = analyze(workflow, [first, second]);
  expect(findings).toHaveLength(2);
  expect(findings.map((finding) => finding.jobId)).toEqual(ids);
  expect(findings.every((finding) => finding.recovered !== true)).toBe(true);
});

it("reads main pushes and PR reruns only, validates artifact identity and keeps partial findings", () => {
  const pr = { ...workflow, event: "pull_request" };
  expect(
    runs(
      { workflow_runs: [{ ...pr, run_attempt: 1 }, pr, workflow, { ...pr, path: "../unsafe" }] },
      true,
    ),
  ).toEqual([pr]);
  const requests: string[] = [];
  const output = collect("a/b", (endpoint) => {
    requests.push(endpoint);
    if (endpoint.includes("event=pull_request")) throw new Error("denied private");
    if (endpoint.includes("event=push")) return { workflow_runs: [workflow] };
    if (endpoint.includes("artifacts?"))
      return {
        artifacts: [1, 2].map((i) => ({
          name: "od-harness-cases-" + i,
          id: i,
          size_in_bytes: 100,
          workflow_run: { id: 11, head_sha: sha },
        })),
      };
    if (endpoint.endsWith("/zip"))
      return endpoint.includes("/1/") ? attempt(1, "failed").cases : attempt(2, "passed").cases;
    return { jobs: [] };
  });
  expect(output).toMatchObject({ partial: true, findings: [{ file, kind: "flaky" }] });
  expect(requests.some((s) => s.includes("logs"))).toBe(false);
  const summary = render(repo.dir, output);
  expect(summary).toContain("history incomplete");
  expect(summary).not.toContain("private");
});

const entry = {
  file,
  owner: "private team",
  fingerprint: "a".repeat(24),
  kind: "flaky",
  issue: "https://github.com/org/repo/issues/1",
  expires: "2099-01-01",
};
it("reads the same repository list from a nested working directory", () => {
  repo.write("sub/file.ts", "export {};");
  repo.write(".harness/known-issues.json", JSON.stringify([entry]));
  expect(historyReport(repo.dir + "/sub", true)).toContain(entry.fingerprint);
});
it("checks expiry, missing fields, unsafe paths and malformed known lists", () => {
  const { write: writeFile } = repo;
  const write = (value: unknown) => writeFile(".harness/known-issues.json", JSON.stringify(value));
  write([
    { ...entry, expires: "2024-02-29" },
    { ...entry, expires: "2024-02-31" },
    { ...entry, owner: " " },
    { ...entry, issue: "wrong" },
    { ...entry, file: "../x" },
  ]);
  expect(known(repo.dir, "2024-03-01").warnings).toHaveLength(5);
  const summary = run(["history", "--known-only"]);
  expect(summary.status).toBe(0);
  expect(summary.stdout.trim().split("\n")).toHaveLength(4);
  expect(summary.stdout).toContain("expired");
  expect(summary.stdout).not.toContain("private");
  write({});
  expect(known(repo.dir, "2024-01-01").warnings).toHaveLength(1);
});

it("keeps known findings visible and does not alter verify status or JSON", () => {
  const finding = analyze(workflow, [attempt(1, "failed"), attempt(2, "passed")])[0]!;
  repo.write(
    ".harness/known-issues.json",
    JSON.stringify([{ ...entry, fingerprint: finding.fingerprint }]),
  );
  expect(render(repo.dir, { repo: "a/b", findings: [finding], partial: false })).toContain("known");
  config({ lint: false, size: false, ratchet: false, extra: [{ id: "fail", run: "exit 1" }] });
  const base = repo.commit();
  repo.commit("CI head");
  const args = ["verify", "--ci", "--base", base];
  function invoke(json: boolean) {
    return spawnSync(process.execPath, [cli, ...args, ...(json ? ["--json"] : [])], {
      cwd: repo.dir,
      encoding: "utf8",
      env: childEnv({ OD_HARNESS_HISTORY: "1", GITHUB_ACTIONS: "true", GITHUB_TOKEN: "" }),
    });
  }
  const text = invoke(false);
  expect(text.status).toBe(1);
  expect(text.stdout).toContain("history incomplete");
  const json = invoke(true);
  expect(json.status).toBe(1);
  expect(JSON.parse(json.stdout)).toMatchObject({ exitCode: 1 });
  expect(json.stdout).not.toContain("Test/CI advisory");
});

it("reuses only safe findings for matching files in the same session", () => {
  const state = {
    projectRoot: repo.dir,
    dirty: true,
    notifiedDirectories: [],
    protectedChanges: {},
    protectionBlocked: false,
  };
  cache(repo.dir, [{ kind: "flaky", file, fingerprint: "d".repeat(24) }]);
  expect(hintsFor(repo.dir, new Set(["another.test.ts"]), state)).toEqual([]);
  expect(hintsFor(repo.dir, new Set([file]), state)[0]).toContain("Wait for readiness");
  expect(hintsFor(repo.dir, new Set([file]), state)).toEqual([]);
});
it.each(["mismatched", "truncated"])(
  "reports %s artifacts as incomplete without downloading their content",
  (scenario) => {
    const downloaded: string[] = [];
    const result = collect("a/b", (path) => {
      if (path.includes("event="))
        return { workflow_runs: path.includes("pull_request") ? [] : [workflow] };
      if (path.includes("artifacts?"))
        return {
          total_count: scenario === "truncated" ? 2 : 1,
          artifacts: [
            {
              id: 7,
              name: "od-harness-cases-1",
              size_in_bytes: 10,
              workflow_run: { id: scenario === "truncated" ? 11 : 12, head_sha: sha },
            },
          ],
        };
      if (path.endsWith("/zip")) downloaded.push(path);
      return { jobs: [] };
    });
    expect(result).toMatchObject({ partial: true, findings: [] });
    expect(downloaded).toEqual([]);
  },
);
