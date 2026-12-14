import { createHash } from "node:crypto";
import path from "node:path";
import { duration, object, validId, type Sample } from "./compare.ts";

export function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

function elapsed(start: unknown, end: unknown): number {
  return typeof start === "string" && typeof end === "string"
    ? Date.parse(end) - Date.parse(start)
    : NaN;
}

function label(name: unknown): string {
  if (typeof name !== "string" || !name) return "";
  if (validId(name) && name.length <= 60 && !name.includes("/")) return name;
  const slug = String(name)
    .replace(/[^a-z0-9_-]+/gi, "-")
    .slice(0, 50);
  return "id-" + slug + "-" + digest(String(name)).slice(0, 8);
}

function github(
  data: Record<string, unknown>,
  jobs: unknown[],
  profile: string,
): Sample | undefined {
  if (
    data.conclusion !== "success" ||
    !Number.isSafeInteger(data.databaseId) ||
    !Number.isSafeInteger(data.attempt) ||
    !Number.isSafeInteger(data.workflowDatabaseId) ||
    !validId(data.event)
  )
    return;
  const run = `${data.databaseId}-${data.attempt}`;
  const prefix = `ci/${data.workflowDatabaseId}/${data.event}`;
  const metrics: Record<string, number> = {};
  const add = (id: string, ms: number): void => {
    if (validId(id) && duration(ms)) metrics[id] = ms;
  };
  add(prefix + "/workflow", elapsed(data.startedAt, data.updatedAt));
  let total = 0;
  let last = -Infinity;
  let lastJob = "";
  for (const job of jobs) {
    if (!object(job) || job.conclusion !== "success" || !label(job.name)) continue;
    const id = prefix + "/job/" + label(job.name);
    const ms = elapsed(job.startedAt, job.completedAt);
    if (!duration(ms)) continue;
    if (Object.hasOwn(metrics, id)) return;
    add(id, ms);
    total += ms;
    const finish = elapsed(data.startedAt, job.completedAt);
    if (finish > last) {
      last = finish;
      lastJob = label(job.name);
    }
    if (Array.isArray(job.steps))
      for (const step of job.steps as unknown[]) {
        if (
          object(step) &&
          step.conclusion === "success" &&
          Number.isSafeInteger(step.number) &&
          label(step.name)
        )
          add(
            id + `/step/${step.number}-${label(step.name)}`,
            elapsed(step.startedAt, step.completedAt),
          );
      }
  }
  add(prefix + "/runner-total", total);
  if (lastJob && validId(lastJob))
    console.error(
      `Run ${run}, last job ${lastJob}, runner total ${(total / 60000).toFixed(2)} min`,
    );
  return { profile, run, source: run, metrics, load: "unknown" };
}

function fileKey(name: string, root: string): string {
  const paths =
    path.win32.isAbsolute(root) && !path.posix.isAbsolute(root) ? path.win32 : path.posix;
  if (paths === path.posix && path.win32.isAbsolute(name) && !path.posix.isAbsolute(name))
    return "";
  const file = (paths.isAbsolute(name) ? paths.relative(root, name) : name).replaceAll("\\", "/");
  return file && !paths.isAbsolute(file) && validId(file) ? "file/" + file : "";
}

// Vitest reports use epoch milliseconds, including fractional milliseconds.
// The suite's wall time belongs to the wrapper, never a sum of file spans.
export function vitestMetrics(data: unknown, root: string): Record<string, number> {
  const metrics: Record<string, number> = {};
  const seen = new Set<string>();
  if (!object(data) || data.success !== true || !Array.isArray(data.testResults)) return metrics;
  for (const result of data.testResults as unknown[]) {
    if (
      !object(result) ||
      result.status !== "passed" ||
      typeof result.name !== "string" ||
      typeof result.startTime !== "number" ||
      result.startTime <= 0 ||
      typeof result.endTime !== "number"
    )
      continue;
    const id = fileKey(result.name, root);
    const ms = result.endTime - result.startTime;
    if (!id || !duration(ms)) continue;
    // Multiple Vitest projects sharing a path need separate reports.
    if (seen.has(id)) delete metrics[id];
    else {
      seen.add(id);
      metrics[id] = ms;
    }
  }
  return metrics;
}

export function importSample(
  raw: string,
  root: string,
  profile: string,
  source: string,
): Sample | undefined {
  const data: unknown = JSON.parse(raw);
  if (!object(data)) return;
  if (Array.isArray(data.jobs)) return github(data, data.jobs, profile);
  if (Array.isArray(data.testResults)) {
    if (
      data.success !== true ||
      typeof data.startTime !== "number" ||
      !Number.isFinite(data.startTime)
    )
      return;
    const run = digest(String(data.startTime));
    return {
      run,
      profile,
      source: source || run,
      load: "unknown",
      metrics: vitestMetrics(data, root),
    };
  }
  if (
    !object(data.metrics) ||
    !validId(data.run) ||
    !validId(data.source) ||
    !validId(data.profile) ||
    data.success !== true
  )
    return;
  const metrics: Record<string, number> = {};
  for (const [id, ms] of Object.entries(data.metrics)) {
    if (/^(command|verify|file|ci)\//.test(id) && validId(id) && duration(ms)) metrics[id] = ms;
  }
  return {
    profile: data.profile,
    source: data.source,
    run: data.run,
    metrics,
    load: data.load === "normal" || data.load === "busy" ? data.load : "unknown",
  };
}
