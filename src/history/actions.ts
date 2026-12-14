import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { childEnv } from "../cli/child-env.ts";
import { object } from "../perf/compare.ts";
import { analyze, runs, type Attempt, type Finding, type Run } from "./evidence.ts";

export interface History {
  repo: string;
  findings: Finding[];
  partial: boolean;
}
type Reader = (endpoint: string) => unknown;

function readCases(api: Reader, run: Run, attempt: number, artifacts: unknown): unknown {
  if (!object(artifacts) || !Array.isArray(artifacts.artifacts)) return;
  const name = "od-harness-cases-" + attempt;
  const matched = artifacts.artifacts.filter((v: unknown) => object(v) && v.name === name);
  if (!matched.length) return;
  const item: unknown = matched[0];
  if (
    matched.length !== 1 ||
    !object(item) ||
    item.expired ||
    !Number.isSafeInteger(item.id) ||
    typeof item.size_in_bytes !== "number" ||
    item.size_in_bytes > 2_000_000 ||
    !object(item.workflow_run) ||
    item.workflow_run.id !== run.id ||
    item.workflow_run.head_sha !== run.head_sha
  )
    throw new Error("Unavailable artifact");
  const payload = api("actions/artifacts/" + item.id + "/zip");
  if (
    !object(payload) ||
    payload.sha !== run.head_sha ||
    payload.attempt !== attempt ||
    typeof payload.profile !== "string" ||
    !payload.profile.trim() ||
    !Array.isArray(payload.cases)
  )
    throw new Error("Incompatible case evidence");
  return payload;
}

export function collect(repo: string, api: Reader): History {
  const findings: Finding[] = [];
  let partial = false;
  for (const pr of [false, true]) {
    let selected: Run[];
    try {
      selected = runs(
        api(
          "actions/runs?status=completed&per_page=100&" +
            (pr ? "event=pull_request" : "event=push&branch=main"),
        ),
        pr,
      );
    } catch {
      partial = true;
      continue;
    }
    for (const run of selected) {
      const attempts: Attempt[] = [];
      let artifacts: unknown;
      try {
        artifacts = api("actions/runs/" + run.id + "/artifacts?per_page=100");
        if (
          !object(artifacts) ||
          !Array.isArray(artifacts.artifacts) ||
          Number(artifacts.total_count) > artifacts.artifacts.length
        ) {
          partial = true;
          artifacts = undefined;
        }
      } catch {
        partial = true;
      }
      for (let n = run.run_attempt; n > Math.max(0, run.run_attempt - 3); n--) {
        const attempt: Attempt = { attempt: n, jobs: undefined };
        try {
          const jobs = api("actions/runs/" + run.id + "/attempts/" + n + "/jobs?per_page=100");
          if (
            !object(jobs) ||
            !Array.isArray(jobs.jobs) ||
            Number(jobs.total_count) > jobs.jobs.length
          )
            partial = true;
          else attempt.jobs = jobs;
        } catch {
          partial = true;
        }
        try {
          attempt.cases = readCases(api, run, n, artifacts);
        } catch {
          partial = true;
        }
        attempts.push(attempt);
      }
      findings.push(...analyze(run, attempts));
    }
  }
  return { repo, findings, partial };
}

// Read one named member to memory. Never extract paths supplied by the archive.
function casesJson(data: Buffer, timeout: number): unknown {
  if (data.length > 2_000_000) throw new Error("Oversized artifact");
  const temp = mkdtempSync(path.join(tmpdir(), "od-cases-"));
  try {
    const zip = path.join(temp, "cases.zip");
    writeFileSync(zip, data, { flag: "wx", mode: 0o600 });
    return JSON.parse(
      execFileSync("unzip", ["-p", zip, "cases.json"], {
        encoding: "utf8",
        env: { PATH: childEnv({}).PATH },
        stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: 8_000_000,
        timeout,
      }),
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export function history(cwd: string): History {
  const end = Date.now() + 30_000;
  const env = childEnv({ GH_PROMPT_DISABLED: "1", GH_HOST: "github.com" });
  const ci = env.GITHUB_ACTIONS === "true";
  const unavailable = { repo: "", findings: [], partial: true };
  if (ci) {
    if (!env.GITHUB_TOKEN) return unavailable;
    env.GH_TOKEN = env.GITHUB_TOKEN;
  }
  function timeout() {
    const ms = end - Date.now();
    if (ms <= 0) throw new Error("History deadline");
    return Math.min(ms, 8000);
  }
  function gh(args: string[]) {
    return execFileSync("gh", args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 16_000_000,
      timeout: timeout(),
    });
  }
  try {
    const repo = ci
      ? env.GITHUB_REPOSITORY
      : gh(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"]).toString().trim();
    if (!repo || !/^[-a-zA-Z0-9_]+\/[-a-zA-Z0-9_.]+$/.test(repo) || repo.includes(".."))
      return unavailable;
    return collect(repo, (endpoint) => {
      const data = gh(["api", "--hostname", "github.com", "repos/" + repo + "/" + endpoint]);
      return endpoint.endsWith("/zip") ? casesJson(data, timeout()) : JSON.parse(data.toString());
    });
  } catch {
    return unavailable;
  }
}
