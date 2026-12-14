import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { constants } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { baseline, validId, type Sample } from "../perf/compare.ts";
import { importSample, vitestMetrics } from "../perf/import.ts";
import { record, report, startLoad, type Settings } from "../perf/report.ts";
import { UsageError } from "./git.ts";

const HELP = `od-harness perf run <id> [--profile name] [--out sample.json] [--vitest fresh.json] -- command [args...]
od-harness perf baseline [--profile name --root dir --source sha] sample.json...
od-harness perf report [--profile name --root dir] [--base ref | --baseline file] [--json] sample.json...
See docs/perf.md for profiles, reporter setup and GitHub Actions inputs.`;

async function timed(
  options: Settings,
  id: string,
  bin: string,
  args: string[],
  vitest: string | undefined,
): Promise<number> {
  const { cwd } = options;
  const file = vitest ? path.resolve(cwd, vitest) : undefined;
  const fresh = file && !existsSync(file);
  const load = startLoad();
  const start = performance.now();
  const code = await new Promise<number>((resolve) => {
    const child = spawn(bin, args, { cwd, stdio: "inherit" });
    const forward = (signal: NodeJS.Signals): void => {
      child.kill(signal);
    };
    const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
    for (const signal of signals) process.on(signal, forward);
    const finish = (status: number): void => {
      for (const name of signals) process.off(name, forward);
      resolve(status);
    };
    child.once("error", (error: NodeJS.ErrnoException) => {
      console.error("perf run: command error", error.code);
      finish(error.code === "ENOENT" ? 127 : 126);
    });
    child.once("close", (status, signal) => {
      finish(status ?? (signal ? 128 + (constants.signals[signal] ?? 0) : 1));
    });
  });
  if (code === 0) {
    const metrics: Record<string, number> = { ["command/" + id]: performance.now() - start };
    if (file) {
      try {
        const files = fresh
          ? vitestMetrics(JSON.parse(readFileSync(file, "utf8")), realpathSync.native(cwd))
          : {};
        if (!Object.keys(files).length)
          console.error("Performance: no fresh passing Vitest results.");
        Object.assign(metrics, files);
      } catch {
        console.error("Performance: could not read Vitest results.");
      }
    }
    record(options, metrics, load);
  }
  return code;
}

export function runPerf(args: string[], cwd: string): number | Promise<number> {
  const [action, ...rest] = args;
  if (action === "--help" || !action) {
    console.log(HELP);
    return 0;
  }
  const split = action === "run" ? rest.indexOf("--") : -1;
  const { values, positionals } = parseArgs({
    args: split < 0 ? rest : rest.slice(0, split),
    allowPositionals: true,
    options: {
      base: { type: "string" },
      baseline: { type: "string" },
      profile: { type: "string" },
      root: { type: "string" },
      source: { type: "string" },
      out: { type: "string" },
      vitest: { type: "string" },
      json: { type: "boolean" },
    },
  });
  const options = { cwd, ...values };
  if (values.profile !== undefined && !validId(values.profile))
    throw new UsageError("invalid performance profile");
  if (action === "run") {
    const [id] = positionals;
    const [bin, ...command] = rest.slice(split + 1);
    if (split < 0 || !bin || !validId(id) || positionals.length !== 1) throw new UsageError(HELP);
    if (values.out && !values.profile) throw new UsageError("--out requires --profile");
    return timed(options, id, bin, command, values.vitest);
  }
  if (!["report", "baseline"].includes(action) || !positionals.length) throw new UsageError(HELP);
  const samples: Sample[] = [];
  for (const file of positionals) {
    try {
      const raw = readFileSync(file === "-" ? 0 : path.resolve(cwd, file), "utf8");
      const sample = importSample(
        raw,
        values.root ?? cwd,
        values.profile ?? "",
        values.source ?? "",
      );
      if (sample && Object.keys(sample.metrics).length) {
        samples.push(sample);
        continue;
      }
    } catch {
      // fail-open: Ignore a bad input without logging its path or contents.
    }
    console.error("Performance: ignored an invalid, empty or unsuccessful sample.");
  }
  if (action === "baseline") {
    if (!samples.length || samples.some((s) => !s.profile || !validId(s.source)))
      throw new UsageError("supply valid profiled samples for a baseline");
    console.log(JSON.stringify(baseline(samples), null, 2));
  } else {
    try {
      report(options, samples, values.json);
    } catch {
      if (values.json) console.log("[]");
      console.error("Performance: unable to write advisory output.");
    }
  }
  return 0;
}
