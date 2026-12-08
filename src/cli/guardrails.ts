import { createHash } from "node:crypto";
import { closeSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import {
  DECISION_LOG_DAYS,
  decisionLogName,
  openDecisionLog,
} from "../hook/runtime/decision-log.ts";
import { hookCommand } from "../hook/runtime/launcher.ts";
import { missing } from "../hook/runtime/io.ts";
import { stateDirectory } from "../hook/runtime/state.ts";
import type { AgentKind, HookEventKind } from "../hook/types.ts";
import { parseProjectJson, readProjectFile, record } from "./agent-project.ts";
import { SANDBOX_RECORD } from "./agent-sandbox.ts";
import { hookLogMode } from "./child-env.ts";
import type { HarnessHooks } from "./config.ts";

/**
 * One guardrail in three states: `configured` in the repository, `active` (it will run: the
 * package is installed and, for Codex, trusted) and `exercised` (how often it ran in the last
 * 14 days of local records). `null` means od-harness cannot tell from this machine.
 */
export interface Guardrail {
  readonly name: string;
  readonly configured: boolean;
  readonly active: boolean | null;
  readonly exercised: number | null;
  readonly detail?: string;
}

const AGENT_HOOKS: Readonly<
  Record<AgentKind, { name: string; file: string; events: readonly HookEventKind[] }>
> = {
  cc: {
    name: "Claude Code hooks",
    file: ".claude/settings.json",
    events: ["session-start", "pre-bash", "pre-edit", "post-tool", "stop"],
  },
  codex: {
    name: "Codex hooks",
    file: ".codex/hooks.json",
    events: ["session-start", "pre-bash", "post-tool", "stop"],
  },
  agy: {
    name: "Antigravity hooks",
    file: ".agents/hooks.json",
    events: ["session-start", "pre-bash", "pre-edit", "post-tool", "pre-invocation", "stop"],
  },
};

function hookEntries(
  value: unknown,
  found: Record<string, unknown>[] = [],
): Record<string, unknown>[] {
  if (Array.isArray(value)) for (const item of value) hookEntries(item, found);
  const object = record(value);
  if (!object) return found;
  if (object["type"] === "command") found.push(object);
  for (const item of Object.values(object)) hookEntries(item, found);
  return found;
}

/** Events whose current od-harness hook command is in the agent's settings file. */
function configuredEvents(root: string, agent: AgentKind): HookEventKind[] {
  const { file, events } = AGENT_HOOKS[agent];
  let entries: Record<string, unknown>[];
  try {
    const content = readProjectFile(root, file);
    if (content === undefined) return [];
    entries = hookEntries(parseProjectJson(content, file));
  } catch {
    // fail-open: An unreadable settings file configures nothing; init --check reports it.
    return [];
  }
  return events.filter((event) => {
    const expected = hookCommand(agent, event);
    const args = JSON.stringify("args" in expected ? expected.args : undefined);
    return entries.some(
      (entry) => entry["command"] === expected.command && JSON.stringify(entry["args"]) === args,
    );
  });
}

interface Records {
  readonly agents: Record<AgentKind, number>;
  readonly rules: Map<string, number>;
  readonly stopSessions: number;
}

function readLog(dir: string, name: string): string {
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

/** Decision log rows and Stop sessions recorded for this repository, or null if unreadable. */
function localRecords(root: string): Records | null {
  const agents = { cc: 0, codex: 0, agy: 0 };
  const rules = new Map<string, number>();
  let dir: string;
  try {
    dir = stateDirectory(false);
  } catch (error) {
    return missing(error) ? { agents, rules, stopSessions: 0 } : null;
  }
  try {
    const repoHash = createHash("sha256").update(root).digest("hex");
    const now = Date.now();
    for (let day = 0; day < DECISION_LOG_DAYS; day++) {
      for (const line of readLog(dir, decisionLogName(now, day)).split("\n")) {
        if (!line) continue;
        let row: Record<string, unknown> | undefined;
        try {
          row = record(JSON.parse(line));
        } catch {
          // fail-open: A damaged row is not counted.
          continue;
        }
        if (row?.["repoHash"] !== repoHash) continue;
        const agent = row["agent"];
        if (agent === "cc" || agent === "codex" || agent === "agy") agents[agent]++;
        const rule = row["ruleId"];
        if (typeof rule === "string") rules.set(rule, (rules.get(rule) ?? 0) + 1);
      }
    }
    let stopSessions = 0;
    const since = now - DECISION_LOG_DAYS * 86_400_000;
    for (const name of readdirSync(dir)) {
      if (!/^(?:cc|codex|agy)-[0-9a-f]{64}\.json$/.test(name)) continue;
      try {
        const file = path.join(dir, name);
        if (statSync(file).mtimeMs < since) continue;
        const state = record(JSON.parse(readFileSync(file, "utf8")));
        if (record(state?.["stopProgress"])?.[root] !== undefined) stopSessions++;
      } catch {
        // fail-open: A session file that is being replaced is not counted.
      }
    }
    return { agents, rules, stopSessions };
  } catch {
    // fail-open: doctor reports unreadable local records as unknown.
    return null;
  }
}

function usesHarnessGates(root: string): boolean {
  try {
    return readdirSync(path.join(root, ".github/workflows")).some(
      (name) =>
        /\.ya?ml$/.test(name) &&
        /od-harness\/\.github\/workflows\/gates\.ya?ml@/.test(
          readFileSync(path.join(root, ".github/workflows", name), "utf8"),
        ),
    );
  } catch {
    // fail-open: No readable workflow directory means no harness-gates job.
    return false;
  }
}

export function guardrailStatus(
  root: string,
  config: HarnessHooks,
  installed: boolean,
  codexTrusted: boolean | null,
): Guardrail[] {
  const canonical = realpathSync.native(root);
  const records = hookLogMode() === "0" ? null : localRecords(canonical);
  const rule = (id: string) => (records ? (records.rules.get(id) ?? 0) : null);
  const stopAgents: AgentKind[] = [];
  const hooks = (["cc", "codex", "agy"] as const).map((agent): Guardrail => {
    const { name, events } = AGENT_HOOKS[agent];
    const configured = configuredEvents(root, agent);
    const complete = configured.length === events.length;
    const trusted = agent === "codex" ? codexTrusted : true;
    const active = complete && installed ? trusted : false;
    if (active !== false && configured.includes("stop")) stopAgents.push(agent);
    return {
      name,
      configured: complete,
      active,
      exercised: records ? records.agents[agent] : null,
      ...(configured.length > 0 && !complete
        ? { detail: `${configured.length} of ${events.length} events; run od-harness init` }
        : {}),
    };
  });
  const viaStop = (on: boolean): boolean | null =>
    !on
      ? false
      : stopAgents.length > 0
        ? true
        : hooks.some((hook) => hook.active === null)
          ? null
          : false;
  const stopCommand = config.stopCommand !== undefined;
  const review = config.independentReview === true;
  const watched = (config.watchFiles?.length ?? 0) > 0;
  const sandbox = (config.sandbox?.length ?? 0) > 0;
  return [
    ...hooks,
    {
      name: "Stop check (hooks.stopCommand)",
      configured: stopCommand,
      active: viaStop(stopCommand),
      exercised: records ? records.stopSessions : null,
      ...(stopCommand ? { detail: "exercised counts sessions in which Stop ran" } : {}),
    },
    {
      name: "Independent review (hooks.independentReview)",
      configured: review,
      active: viaStop(review && stopCommand),
      exercised: rule("independent-review"),
      ...(review ? { detail: "each host also needs a Sonnet-capable claude on PATH" } : {}),
    },
    {
      name: "Watched files advisory (hooks.watchFiles)",
      configured: watched,
      active: viaStop(watched),
      exercised: rule("watched-files"),
    },
    {
      name: "OS sandbox (hooks.sandbox)",
      configured: sandbox,
      active: sandbox ? readProjectFile(root, SANDBOX_RECORD) !== undefined : false,
      exercised: null,
      ...(sandbox ? { detail: "the OS enforces it; nothing records its use" } : {}),
    },
    {
      name: "CI gates (harness-gates workflow)",
      configured: usesHarnessGates(root),
      active: null,
      exercised: null,
      detail: "CI and branch rules decide; check them on the server",
    },
  ];
}

function label(value: boolean | number | null): string {
  if (value === null) return "unknown";
  if (typeof value === "number") return String(value);
  return value ? "yes" : "no";
}

export function guardrailLines(guardrails: readonly Guardrail[]): string[] {
  return [
    `Guardrails (configured / active / exercised in the last ${DECISION_LOG_DAYS} days):`,
    ...guardrails.map(
      ({ name, configured, active, exercised, detail }) =>
        `- ${name}: ${label(configured)} / ${label(active)} / ${label(exercised)}${detail ? ` (${detail})` : ""}`,
    ),
  ];
}
