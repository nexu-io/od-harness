import { closeSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  DECISION_LOG_DAYS,
  decisionLogName,
  openDecisionLog,
} from "../hook/runtime/decision-log.ts";
import { missing } from "../hook/runtime/io.ts";
import { stateDirectory } from "../hook/runtime/state.ts";
import { isAgentKind, type AgentKind, type PreToolDecision } from "../hook/types.ts";
import { hookLogMode } from "./child-env.ts";
import type { DiagnosticReport } from "./diagnostic.ts";
import { formatOption, outputFormat, print, printReport } from "./gate-output.ts";
import { EnvironmentError, UsageError } from "./git.ts";

const HOOKS_REPORT_USAGE = "Usage: od-harness hooks report [--days N] [--format text|json]";

interface DecisionRow {
  agent: AgentKind;
  decision: PreToolDecision | "block";
  ruleId: string;
  reason: string;
  command?: string;
}

interface Group {
  agent: AgentKind;
  decision: PreToolDecision | "block";
  ruleId: string;
  count: number;
}

function parseRow(line: string): DecisionRow | undefined {
  try {
    const row = JSON.parse(line) as Partial<DecisionRow> | null;
    if (
      row &&
      typeof row.agent === "string" &&
      isAgentKind(row.agent) &&
      (row.decision === "allow" ||
        row.decision === "allow-with-notice" ||
        row.decision === "ask" ||
        row.decision === "block" ||
        row.decision === "deny") &&
      typeof row.ruleId === "string" &&
      /^[a-z0-9-]+$/.test(row.ruleId) &&
      typeof row.reason === "string" &&
      (row.command === undefined || typeof row.command === "string")
    ) {
      return row as DecisionRow;
    }
  } catch {
    // fail-open: The report counts this row as invalid and continues.
    return undefined;
  }
  return undefined;
}

function readDay(dir: string, name: string): string {
  try {
    const { fd } = openDecisionLog(path.join(dir, name));
    try {
      return readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (missing(error)) return "";
    throw error;
  }
}

function* decisionLines(days: number): Generator<string> {
  try {
    const dir = stateDirectory(false);
    const now = Date.now();
    for (let i = 0; i < days; i++) {
      for (const line of readDay(dir, decisionLogName(now, i)).split("\n")) {
        if (line !== "") yield line;
      }
    }
  } catch (error) {
    if (missing(error)) return;
    throw new EnvironmentError(
      "Cannot read hook decision logs. Set TMPDIR (TEMP on Windows) to a directory you own, or ensure the hook state directory and log files are private, owned by you, and free of links.",
      { cause: error },
    );
  }
}

function summarize(days: number, full: boolean) {
  const grouped = new Map<string, Group>();
  const agents = { cc: 0, codex: 0, agy: 0 };
  const interventions = new Map<string, { ruleId: string; count: number; exampleReason: string }>();
  const commandSamples: Omit<DecisionRow, "reason">[] = [];
  const independentReview = { triggered: 0, blocked: 0 };
  let watchedFiles = 0;
  let total = 0;
  let skipped = 0;

  for (const line of decisionLines(days)) {
    const row = parseRow(line);
    if (!row) {
      skipped++;
      continue;
    }
    const { agent, decision, reason, command } = row;
    // Keep depth denials in the same group as logs written before the rule split.
    const ruleId = row.ruleId === "script-depth-deny" ? "opaque-deny" : row.ruleId;
    // A watched-files notice is a Stop advisory, not a tool decision: counted on its own.
    if (ruleId === "watched-files") {
      watchedFiles++;
      continue;
    }
    total++;
    if (ruleId === "independent-review") {
      independentReview.triggered++;
      if (decision === "block") independentReview.blocked++;
    }
    agents[agent]++;
    const key = `${agent}/${decision}/${ruleId}`;
    const group = grouped.get(key) ?? { agent, decision, ruleId, count: 0 };
    group.count++;
    grouped.set(key, group);

    if (decision !== "allow") {
      const rule = interventions.get(ruleId) ?? { ruleId, count: 0, exampleReason: reason };
      rule.count++;
      interventions.set(ruleId, rule);
      if (full && command !== undefined && commandSamples.length < 5) {
        commandSamples.push({ agent, decision, ruleId: row.ruleId, command });
      }
    }
  }
  const groups = [...grouped.values()]
    .toSorted(
      (a, b) =>
        a.agent.localeCompare(b.agent) ||
        a.decision.localeCompare(b.decision) ||
        a.ruleId.localeCompare(b.ruleId),
    )
    .map((group) => ({
      ...group,
      ratio: group.count / total,
      agentRatio: group.count / agents[group.agent],
    }));
  const topRules = [...interventions.values()]
    .toSorted((a, b) => b.count - a.count || a.ruleId.localeCompare(b.ruleId))
    .map((rule) => ({ ...rule, ratio: rule.count / total }));
  const notes = skipped > 0 ? [`Skipped ${skipped} invalid decision log rows.`] : [];
  return {
    days,
    total,
    independentReview,
    watchedFiles,
    groups,
    topRules,
    notes,
    ...(full ? { commandSamples } : {}),
  };
}

function percentage(ratio: number): string {
  return `${(ratio * 100).toFixed(2)}%`;
}

export function runHooksReport(args: string[]): number {
  const { values } = parseArgs({
    args,
    options: { days: { type: "string" }, format: formatOption, help: { type: "boolean" } },
  });
  if (values.help) {
    console.log(HOOKS_REPORT_USAGE);
    return 0;
  }
  if (values.format !== undefined && values.format !== "text" && values.format !== "json") {
    throw new UsageError("--format accepts text or json");
  }
  const format = outputFormat(values.format);
  const rawDays = values.days ?? String(DECISION_LOG_DAYS);
  const days = Number(rawDays);
  if (!/^[0-9]+$/.test(rawDays) || days < 1 || days > DECISION_LOG_DAYS) {
    throw new UsageError(`--days must be a decimal integer from 1 to ${DECISION_LOG_DAYS}`);
  }
  const stats = summarize(days, hookLogMode() === "full");
  const summary = `${stats.total} recorded decisions over ${days} UTC ${days === 1 ? "day" : "days"}`;
  if (format === "json") {
    const report = { ok: true, diagnostics: [], summary, ...stats } satisfies DiagnosticReport &
      typeof stats;
    printReport(report);
    return 0;
  }
  print("hooks report", { ok: true, errors: [], notes: stats.notes }, summary);
  if (stats.independentReview.triggered) {
    console.log(
      `  Independent reviews: ${stats.independentReview.triggered} triggered, ${stats.independentReview.blocked} blocked`,
    );
  }
  if (stats.watchedFiles) console.log(`  Watched files notices: ${stats.watchedFiles}`);
  for (const { agent, decision, ruleId, count, ratio, agentRatio } of stats.groups) {
    console.log(
      `  ${agent} ${decision} ${ruleId}: ${count} (${percentage(ratio)} overall, ${percentage(agentRatio)} of ${agent})`,
    );
  }
  if (stats.topRules.length > 0) console.log("Rules with the most interventions:");
  for (const { ruleId, count, exampleReason } of stats.topRules) {
    console.log(`  ${ruleId}: ${count} (${JSON.stringify(exampleReason)})`);
  }
  if (stats.commandSamples?.length) console.log("Command samples:");
  for (const { agent, decision, ruleId, command } of stats.commandSamples ?? []) {
    console.log(`  ${agent} ${decision} ${ruleId}: ${JSON.stringify(command)}`);
  }
  return 0;
}
