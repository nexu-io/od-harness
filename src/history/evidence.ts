import { object } from "../perf/compare.ts";
import { digest } from "../perf/import.ts";

export const fixes = {
  flaky: "Wait for readiness and isolate ports and temporary directories.",
  ambiguous: "Give duplicate tests unique names or stable parameter IDs.",
  code: "Inspect the first compiler or lint diagnostic.",
  test: "Check fixture setup, teardown and shared state.",
  environment: "Check runner setup and installed dependencies.",
  external: "Check service availability and rate limits.",
  unknown: "Inspect the first failed step before assigning a cause.",
};
type Kind = keyof typeof fixes;
export type Hint = { fingerprint: string; kind: Kind; file: string };
export interface Finding extends Hint {
  run: number;
  attempt: number;
  step?: number;
  recovered?: boolean;
  jobName?: string;
  jobId?: number;
  jobUrl?: string;
}
export interface Run {
  id: number;
  head_sha: string;
  run_attempt: number;
  workflow_id: number;
  path: string;
  event: string;
  head_branch: string;
}
export interface Attempt {
  attempt: number;
  jobs: unknown;
  cases?: unknown;
  head_sha?: string;
}

export function safePath(file: unknown): file is string {
  return (
    typeof file === "string" &&
    /^[a-zA-Z0-9_.-][a-zA-Z0-9_./-]{0,199}$/.test(file) &&
    file.split("/").every((p) => p && p !== ".." && p !== ".")
  );
}
function positive(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0;
}
function sha(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
}
function jobUrl(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+\/job\/\d+$/.test(value)
  );
}
export function runs(value: unknown, pr: boolean): Run[] {
  if (!object(value) || !Array.isArray(value.workflow_runs)) throw new Error("Missing runs");
  return value.workflow_runs
    .filter(
      (r: unknown): r is Run =>
        object(r) &&
        positive(r.id) &&
        positive(r.run_attempt) &&
        positive(r.workflow_id) &&
        typeof r.head_sha === "string" &&
        /^[a-f0-9]{40}$/.test(r.head_sha) &&
        typeof r.event === "string" &&
        typeof r.head_branch === "string" &&
        safePath(r.path) &&
        r.path.startsWith(".github/workflows/") &&
        r.status === "completed" &&
        (pr
          ? r.event === "pull_request" && r.run_attempt > 1
          : r.event === "push" && r.head_branch === "main"),
    )
    .slice(0, 4);
}

// Classify the phase, not the root cause. A generic test command supplies too little evidence.
function category(name: unknown): Kind {
  if (typeof name !== "string") return "unknown";
  const step = name.trim().toLowerCase();
  if (
    /^(?:typecheck|type check|lint|compile|run (?:npm run |pnpm (?:run )?)(?:typecheck|lint))$/.test(
      step,
    )
  )
    return "code";
  if (/^(?:test fixture setup|test fixture teardown|prepare test fixtures)$/.test(step))
    return "test";
  if (/^(?:set up job|set up node|setup node|run actions\/(?:checkout|setup-node)@\S+)$/.test(step))
    return "environment";
  if (/^(?:external service health check|upstream rate limit check)$/.test(step)) return "external";
  return "unknown";
}

function jobResults(run: Run, history: Attempt[]): Finding[] {
  const failed = new Map<string, { finding: Finding; headSha?: string }>();
  for (const { attempt, jobs, head_sha: attemptSha } of history) {
    if (!object(jobs) || !Array.isArray(jobs.jobs)) continue;
    if (run.event !== "push" && sha(attemptSha) && attemptSha !== run.head_sha) continue;
    const names = new Map<string, number>();
    for (const j of jobs.jobs) {
      if (object(j) && typeof j.name === "string") names.set(j.name, (names.get(j.name) ?? 0) + 1);
    }
    const seen = new Map<string, number>();
    for (const j of jobs.jobs) {
      const name = object(j) && typeof j.name === "string" && j.name.trim() ? j.name : undefined;
      const id = object(j) && positive(j.id) ? j.id : undefined;
      const ordinal = name === undefined ? undefined : (seen.get(name) ?? 0);
      if (name !== undefined) seen.set(name, (ordinal ?? 0) + 1);
      const ambiguous = name !== undefined && names.get(name)! > 1;
      const logical = ambiguous
        ? JSON.stringify(["ambiguous", name, attempt, id ?? ordinal])
        : (name ?? id);
      if (
        !object(j) ||
        j.run_id !== run.id ||
        (run.event !== "push" && j.head_sha !== run.head_sha) ||
        j.run_attempt !== attempt ||
        (!name && !id) ||
        logical === undefined
      )
        continue;
      const fingerprint = digest(JSON.stringify([run.workflow_id, logical]));
      const headSha = sha(attemptSha) ? attemptSha : sha(j.head_sha) ? j.head_sha : undefined;
      if (j.conclusion === "success") {
        const previous = failed.get(fingerprint);
        if (
          previous &&
          (run.event === "push" || (previous.headSha && headSha && previous.headSha === headSha))
        )
          previous.finding.recovered = true;
        continue;
      }
      if (j.conclusion !== "failure" && j.conclusion !== "timed_out") continue;
      const first = Array.isArray(j.steps)
        ? j.steps
            .filter(
              (s: unknown): s is { name: unknown; number: number } =>
                object(s) &&
                positive(s.number) &&
                (s.conclusion === "failure" || s.conclusion === "timed_out"),
            )
            .toSorted((a, b) => a.number - b.number)[0]
        : undefined;
      failed.set(fingerprint, {
        finding: {
          kind: category(first?.name),
          fingerprint,
          file: run.path,
          run: run.id,
          attempt,
          recovered: false,
          ...(name && { jobName: name }),
          ...(id && { jobId: id }),
          ...(jobUrl(j.html_url) && { jobUrl: j.html_url }),
          ...(first && { step: first.number }),
        },
        ...(headSha && { headSha }),
      });
    }
  }
  return [...failed.values()].map(({ finding }) => finding);
}

export function analyze(run: Run, source: Attempt[]): Finding[] {
  const history = source
    .filter((a) => positive(a.attempt) && a.attempt <= run.run_attempt)
    .toSorted((a, b) => a.attempt - b.attempt);
  const cases = new Map<
    string,
    { file: string; bad?: number; good?: number; duplicate?: number }
  >();
  const findings = new Map<string, Finding>();
  for (const { attempt, cases: report, head_sha: attemptSha } of history) {
    if (
      !object(report) ||
      !Array.isArray(report.cases) ||
      (run.event !== "push" && sha(attemptSha) && attemptSha !== run.head_sha) ||
      !sha(report.sha) ||
      report.sha !== run.head_sha ||
      report.attempt !== attempt ||
      typeof report.profile !== "string" ||
      !report.profile.trim()
    )
      continue;
    const seen = new Set<string>();
    for (const c of report.cases) {
      if (!object(c) || !safePath(c.file) || typeof c.id !== "string" || !c.id.trim()) continue;
      const id = digest(JSON.stringify([run.workflow_id, report.profile, c.file, c.id]));
      const record = cases.get(id) ?? { file: c.file };
      if (seen.has(id)) record.duplicate = attempt;
      seen.add(id);
      // Retries need explicit outcomes. A retry count alone is not evidence.
      const outcomes = Array.isArray(c.outcomes) ? c.outcomes : [c.status];
      if (outcomes.includes("passed")) record.good = attempt;
      if (outcomes.includes("failed")) record.bad = attempt;
      cases.set(id, record);
    }
  }
  for (const [id, c] of cases) {
    const evidence = c.duplicate ?? (c.good && c.bad);
    if (!evidence) continue;
    const fingerprint = c.duplicate ? digest("file/" + c.file) : id;
    findings.set(fingerprint, {
      kind: c.duplicate ? "ambiguous" : "flaky",
      fingerprint,
      file: c.file,
      run: run.id,
      attempt: evidence,
    });
  }
  return [...findings.values(), ...jobResults(run, history)];
}
