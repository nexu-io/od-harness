import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { repo } from "./repo-fixture.ts";
import { lines } from "./repo.ts";
import { config, run, verify } from "./verify-fixture.ts";

afterEach(() => vi.unstubAllEnvs());

function baseline(count: number): void {
  repo.write("oxlint-suppressions.json", JSON.stringify({ "big.ts": { "no-console": { count } } }));
}

function start(): string {
  config({ lint: false });
  repo.write("big.ts", lines(810));
  baseline(1);
  return repo.commit("initial main");
}

function advanceMain(): string {
  repo.write("big.ts", lines(820));
  baseline(2);
  return repo.commit("main grows");
}

function mergeEvent(base: string, topic: string): void {
  const event = path.join(repo.dir, ".git", "event.json");
  writeFileSync(
    event,
    JSON.stringify({ pull_request: { base: { sha: base }, head: { sha: topic } } }),
  );
  vi.stubEnv("GITHUB_EVENT_PATH", event);
  vi.stubEnv("GITHUB_EVENT_NAME", "pull_request");
  vi.stubEnv("GITHUB_REF", "refs/pull/114/merge");
  vi.stubEnv("GITHUB_SHA", repo.git("rev-parse", "HEAD"));
}

it("keeps an old ancestor without PR metadata and accepts the current integration ref", () => {
  const stale = start();
  const target = advanceMain();
  repo.git("switch", "-qc", "topic");
  repo.write("topic.ts", lines(1));
  repo.commit();
  const old = verify(["--ci", "--base", stale, "--json"], 1);
  expect(old.base).toBe(stale);
  expect(old.changedFiles).toEqual(["big.ts", "oxlint-suppressions.json", "topic.ts"]);
  expect(old.diagnostics.map(({ kind }) => kind)).toEqual(["size-limit", "suppression-growth"]);
  expect(verify(["--ci", "--base", "main", "--json"], 0)).toMatchObject({
    base: target,
    changedFiles: ["topic.ts"],
    diagnostics: [],
  });
});

it("uses the actual target of a GitHub test merge when the event SHA is stale", () => {
  const stale = start();
  repo.git("switch", "-qc", "topic");
  repo.write("topic.ts", lines(1));
  const topic = repo.commit();
  repo.git("switch", "-q", "main");
  const target = advanceMain();
  repo.git("merge", "-q", "--no-edit", "topic");
  mergeEvent(stale, topic);
  vi.stubEnv("HARNESS_BASE_REF", stale);
  for (const args of [
    ["size"],
    ["ratchet", "--base", stale],
    ["verify", "--ci", "--base", stale],
  ]) {
    const result = run([...args, "--format=json"], true);
    expect(result.status, result.stderr || result.stdout).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.diagnostics).toEqual([]);
    expect(report.base).toBe(target);
    if (args[0] === "verify") expect(report.changedFiles).toEqual(["topic.ts"]);
  }
  repo.write("big.ts", lines(821));
  baseline(3);
  const result = run(["verify", "--ci", "--base", stale, "--json"], true);
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout).diagnostics).toMatchObject([
    { kind: "size-limit", file: "big.ts", line: 821 },
    {
      kind: "suppression-growth",
      rule: "no-console",
      message: expect.stringContaining("grew from 2 to 3"),
    },
  ]);
});

it("keeps a different ref's merge base even when it coincides with the event SHA", () => {
  const stale = start();
  repo.git("switch", "-qc", "other");
  const other = repo.commit();
  repo.git("switch", "-qc", "topic", stale);
  repo.write("topic.ts", lines(1));
  const topic = repo.commit();
  repo.git("switch", "-q", "main");
  advanceMain();
  repo.git("merge", "-q", "--no-edit", "topic");
  mergeEvent(stale, topic);
  const result = run(["verify", "--ci", "--base", other, "--json"], true);
  expect(result.status, result.stderr || result.stdout).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({
    base: stale,
    diagnostics: [
      { kind: "size-limit", line: 811 },
      { kind: "suppression-growth", rule: "no-console" },
    ],
  });
});

it("retains committed topic violations after merging main and after main advances again", () => {
  start();
  repo.git("switch", "-qc", "topic");
  repo.write("topic.ts", lines(801));
  baseline(2);
  repo.commit();
  repo.git("switch", "-q", "main");
  repo.write("main.ts", lines(1));
  const integrated = repo.commit();
  repo.git("switch", "-q", "topic");
  repo.git("merge", "-q", "--no-edit", "main");
  repo.git("switch", "-q", "main");
  baseline(2);
  repo.write("main.ts", lines(2));
  const tip = repo.commit();
  repo.git("switch", "-q", "topic");
  for (const base of [integrated, tip]) {
    const report = verify(["--ci", "--base", base, "--json"], 1);
    expect(report.base).toBe(integrated);
    expect(report.changedFiles).toEqual(["oxlint-suppressions.json", "topic.ts"]);
    expect(report.diagnostics).toMatchObject([
      { kind: "size-limit", file: "topic.ts", line: 801 },
      {
        kind: "suppression-growth",
        rule: "no-console",
        message: expect.stringContaining("grew from 1 to 2"),
      },
    ]);
  }
});
