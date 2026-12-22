import { createHash } from "node:crypto";
import { closeSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  DECISION_LOG_DAYS,
  decisionLogName,
  openDecisionLog,
} from "../hook/runtime/decision-log.ts";
import { missing } from "../hook/runtime/io.ts";
import { stateDirectory } from "../hook/runtime/state.ts";
import type { AgentKind } from "../hook/types.ts";
import { AGY_SETTINGS, CODEX_SETTINGS, claudeSettings } from "./agent-hooks.ts";
import { parseProjectJson, readProjectFile, record } from "./agent-project.ts";
import { claudeConfigDir, hookLogMode } from "./child-env.ts";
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

const AGENT_HOOKS: Readonly<Record<AgentKind, { name: string; file: string; slots: Json }>> = {
  cc: {
    name: "Claude Code hooks",
    file: ".claude/settings.json",
    slots: record(claudeSettings(undefined, "settings")["hooks"]) ?? {},
  },
  codex: { name: "Codex hooks", file: ".codex/hooks.json", slots: CODEX_SETTINGS.hooks },
  agy: {
    name: "Antigravity hooks",
    file: ".agents/hooks.json",
    slots: AGY_SETTINGS["od-harness"] ?? {},
  },
};

type Json = Record<string, unknown>;

/** Each generated hook as its event slot, matcher and command entry. */
function expectedHooks(slots: Json): { slot: string; matcher: unknown; hook: unknown }[] {
  return Object.entries(slots).flatMap(([slot, groups]) =>
    (Array.isArray(groups) ? groups : []).flatMap((group: unknown) => {
      const entry = record(group);
      const hooks = entry?.["hooks"];
      return Array.isArray(hooks)
        ? hooks.map((hook: unknown) => ({ slot, matcher: entry?.["matcher"], hook }))
        : [{ slot, matcher: undefined, hook: group }];
    }),
  );
}

/**
 * How many of the generated hooks the settings file holds unchanged, in their event slot and with
 * their matcher: a renamed slot, a dropped `onFailure` or a stale command does not count.
 */
function configuredHooks(
  root: string,
  agent: AgentKind,
): { found: number; total: number; file: boolean } {
  const { file, slots } = AGENT_HOOKS[agent];
  const expected = expectedHooks(slots);
  let actual: Json;
  try {
    const content = readProjectFile(root, file);
    if (content === undefined) return { found: 0, total: expected.length, file: false };
    const parsed = parseProjectJson(content, file);
    actual = (agent === "agy" ? record(parsed["od-harness"]) : record(parsed["hooks"])) ?? {};
  } catch {
    // fail-open: An unreadable settings file configures nothing; init --check reports it.
    return { found: 0, total: expected.length, file: true };
  }
  const present = expectedHooks(actual);
  const found = expected.filter((want) =>
    present.some(
      (have) =>
        have.slot === want.slot &&
        isDeepStrictEqual(have.matcher, want.matcher) &&
        isDeepStrictEqual(have.hook, want.hook),
    ),
  ).length;
  return { found, total: expected.length, file: true };
}

function disableAllHooks(directory: string, file: string): boolean | undefined {
  try {
    const content = readProjectFile(directory, file);
    if (content === undefined) return undefined;
    const value = parseProjectJson(content, file)["disableAllHooks"];
    return typeof value === "boolean" ? value : undefined;
  } catch {
    // fail-open: Ignore unreadable or malformed settings.
    return undefined;
  }
}

/** Only a local false can override a user or shared project true (Claude Code 2.1.353+). */
function claudeHooksDisabledBy(root: string): string | undefined {
  const localFile = ".claude/settings.local.json";
  const local = disableAllHooks(root, localFile);
  if (local !== undefined) return local ? localFile : undefined;

  const sources: string[] = [];
  const config = claudeConfigDir();
  if (disableAllHooks(config || path.join(homedir(), ".claude"), "settings.json")) {
    sources.push(config ? "$CLAUDE_CONFIG_DIR/settings.json" : "~/.claude/settings.json");
  }
  const project = AGENT_HOOKS.cc.file;
  if (disableAllHooks(root, project)) sources.push(project);
  return sources.length ? sources.join(" and ") : undefined;
}

interface Records {
  readonly agents: Record<AgentKind, number>;
  readonly rules: Map<string, number>;
  readonly stopChecks: number;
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
    return missing(error) ? { agents, rules, stopChecks: 0 } : null;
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
    let stopChecks = 0;
    const since = now - DECISION_LOG_DAYS * 86_400_000;
    for (const name of readdirSync(dir)) {
      if (!/^(?:cc|codex|agy)-[0-9a-f]{64}\.json$/.test(name)) continue;
      try {
        const file = path.join(dir, name);
        if (statSync(file).mtimeMs < since) continue;
        const state = record(JSON.parse(readFileSync(file, "utf8")));
        const checks = record(record(state?.["repositories"])?.[root])?.["stopChecks"];
        if (typeof checks === "number") stopChecks += checks;
      } catch {
        // fail-open: A session file that is being replaced is not counted.
      }
    }
    return { agents, rules, stopChecks };
  } catch {
    // fail-open: doctor reports unreadable local records as unknown.
    return null;
  }
}

function usesHarnessGates(root: string): boolean {
  const dir = path.join(root, ".github/workflows");
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    // fail-open: No readable workflow directory means no harness-gates job.
    return false;
  }
  return names.some((name) => {
    if (!/\.ya?ml$/.test(name)) return false;
    try {
      return /^\s*(?:-\s*)?uses:\s*["']?[\w.-]+\/od-harness\/\.github\/workflows\/gates\.ya?ml@/m.test(
        readFileSync(path.join(dir, name), "utf8"),
      );
    } catch {
      // fail-open: An unreadable entry is not a workflow.
      return false;
    }
  });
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
  let stopUnknown = false;
  const hooks = (["cc", "codex", "agy"] as const).map((agent): Guardrail => {
    const { name } = AGENT_HOOKS[agent];
    const { found, total, file } = configuredHooks(root, agent);
    const complete = found === total;
    const disabled = agent === "cc" && complete ? claudeHooksDisabledBy(root) : undefined;
    const trusted = agent === "codex" ? codexTrusted : true;
    const active = complete && installed && !disabled ? trusted : false;
    if (active === true) stopAgents.push(agent);
    if (active === null) stopUnknown = true;
    const detail = disabled
      ? `disableAllHooks is set in ${disabled}`
      : file && !complete
        ? `${found} of ${total} hooks match the generated settings; run od-harness init`
        : undefined;
    return {
      name,
      configured: complete,
      active,
      exercised: records ? records.agents[agent] : null,
      ...(detail ? { detail } : {}),
    };
  });
  const viaStop = (on: boolean): boolean | null =>
    !on ? false : stopAgents.length > 0 ? true : stopUnknown ? null : false;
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
      exercised: records ? records.stopChecks : null,
      ...(stopCommand ? { detail: "exercised counts checks Stop ran or reused" } : {}),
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
      active: sandbox ? null : false,
      exercised: null,
      ...(sandbox
        ? { detail: "run od-harness init --check to verify the settings; the OS enforces it" }
        : {}),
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
