import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism, loadavg } from "node:os";
import path from "node:path";
import { childEnv, inCI, isGitHubActions } from "../cli/child-env.ts";
import { mergeBase, resolveRef, showFile } from "../cli/git.ts";
import type { VerifyCheck } from "../cli/diagnostic.ts";
import { compare, describeFinding, validId, type Sample } from "./compare.ts";
import { digest } from "./import.ts";
import { publish } from "./notice.ts";

export interface Settings {
  cwd: string;
  base?: string | undefined;
  baseline?: string | undefined;
  out?: string | undefined;
  profile?: string | undefined;
}

function readBaseline(options: Settings): unknown {
  try {
    const { cwd, baseline, base } = options;
    const text = baseline
      ? readFileSync(path.resolve(cwd, baseline), "utf8")
      : showFile(
          cwd,
          base ? resolveRef(cwd, base) : mergeBase(cwd, "origin/main"),
          ".harness/perf-baseline.json",
        );
    if (text) return JSON.parse(text);
  } catch {
    // fail-open: A missing ref, shallow checkout or malformed baseline still permits file budgets.
    return;
  }
}

export function report(options: Settings, samples: Sample[], json = false): void {
  if (!samples.length || samples.some((s) => s.profile !== samples[0]?.profile)) {
    if (json) console.log("[]");
    console.error(
      "Performance: no usable samples or mixed profiles. Supply comparable successful runs.",
    );
    return;
  }
  const findings = compare(samples, readBaseline(options));
  const lines = findings.slice(0, 3).map(describeFinding);
  if (json) {
    console.log(JSON.stringify(findings));
    return;
  }
  if (lines.length) console.log(lines.join("\n"));
  else console.log("Performance: no threshold crossed for comparable metrics or file budgets.");
  const summary = childEnv({}).GITHUB_STEP_SUMMARY;
  if (lines.length && isGitHubActions() && summary) {
    appendFileSync(
      summary,
      "\n### Performance hints\n\n" + lines.map((l) => "- `" + l + "`\n").join(""),
    );
  }
  if (findings[0] && !inCI()) console.log(publish(options.cwd, findings[0]));
}

export function startLoad(): Sample["load"] {
  if (process.platform === "win32") return "unknown";
  return (loadavg()[0] ?? Infinity) >= availableParallelism() ? "busy" : "normal";
}

export function record(
  options: Settings,
  metrics: Record<string, number>,
  load: Sample["load"],
  silent = false,
): void {
  try {
    const { cwd, profile, out } = options;
    const run = randomUUID();
    let source: string = run;
    if (out) {
      try {
        source = resolveRef(cwd, "HEAD");
      } catch {
        // fail-open: A command outside a checkout still has a unique run ID.
      }
    }
    const group = validId(profile)
      ? [
          profile,
          process.platform,
          process.arch,
          availableParallelism(),
          "node" + process.versions.node.split(".")[0],
        ].join("/")
      : "";
    const sample: Sample = { run, source, metrics, load, profile: group };
    if (out && validId(group)) {
      try {
        writeFileSync(path.resolve(cwd, out), JSON.stringify({ ...sample, success: true }) + "\n", {
          flag: "wx",
          mode: 0o600,
        });
      } catch {
        if (!silent)
          console.error("Performance: could not create sample. Use a fresh output path.");
      }
    }
    if (!silent) report(options, [sample]);
  } catch {
    // fail-open: Optional reporting never changes the outcome of the observed command.
  }
}

export function verifyTimings(
  cwd: string,
  base: string,
  mode: string,
  files: string[],
  checks: VerifyCheck[],
  ms: number,
  load: Sample["load"],
  json: boolean,
): void {
  const { OD_HARNESS_PERF_PROFILE: profile, OD_HARNESS_PERF_OUTPUT: out } = childEnv({});
  if (!profile) return;
  const scope = mode === "ci" ? "ci" : mode + "-" + digest(JSON.stringify(files));
  const prefix = "verify/" + scope + "/";
  const metrics: Record<string, number> = { [prefix + "total"]: ms };
  for (const c of checks)
    if (c.status === "passed" && validId(c.id)) metrics[prefix + c.id] = c.durationMs;
  record({ cwd, base, profile, out }, metrics, load, json);
}
