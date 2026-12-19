import { randomUUID } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Observation } from "./cross-agent-harness.ts";
import type { HookResult, ProcessTiming } from "./run-hook.ts";

export function reasonCategory(text: string, rule: unknown): string {
  if (rule === "allow") return "allow";
  if (rule !== "hook-error") return "policy";
  if (text.includes("hook exceeded its internal deadline")) return "deadline";
  if (text.includes("Git is unavailable or did not complete (ETIMEDOUT)")) return "git-timeout";
  if (/\block\b|\.lock\b/i.test(text)) return "lock";
  return "hook-error";
}

export async function measure(
  dir: string,
  tmp: string,
  label: { agent: string; id: string; mode: string; launcher: string; call: number },
  run: (parent: ProcessTiming) => Promise<HookResult>,
  observe: (result: HookResult) => Observation,
): Promise<Observation> {
  const file = path.join(tmp, "phases.json");
  rmSync(file, { force: true });
  const parent: ProcessTiming = { firstByteMs: null };
  let result: HookResult | undefined;
  let seen: Observation | undefined;
  try {
    result = await run(parent);
    seen = observe(result);
    return seen;
  } finally {
    let child: unknown;
    try {
      child = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      // A killed child may leave no sample or only a prefix of the JSON.
      child = null;
    }
    const ruleId = seen?.audit["ruleId"];
    const reason = seen
      ? reasonCategory(seen.text, ruleId)
      : parent.killed
        ? "parent-killed"
        : result?.status === 0
          ? "invalid-output"
          : "launch";
    const row = {
      ...label,
      parent,
      child,
      status: result?.status ?? null,
      ruleId,
      decision: seen?.decision,
      reason,
    };
    writeSample(dir, row, seen !== undefined);
  }
}

function writeSample(dir: string, row: object, observed: boolean): void {
  try {
    writeFileSync(path.join(dir, randomUUID() + ".json"), JSON.stringify(row), {
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    // Surface a broken output directory only if run and observe both succeeded.
    if (observed) throw error;
  }
}
