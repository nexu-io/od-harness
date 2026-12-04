// Three-agent hook output rendering and fail-closed / fail-open error rendering (Plan 2.4.3, G2 1.2-1.4).
// - cc: empirically verified on Claude Code 2.1.332.
// - agy: empirically verified on Antigravity CLI 1.5.21 (PreToolUse MUST emit explicit `decision`, never `{}`).
// - codex: implemented from official `codex_hooks.md` (never emits `ask` or unsupported PreToolUse fields);
//   pending live-machine verification (G2 6.1).
import {
  isPreToolEvent,
  type AgentKind,
  type HookEventKind,
  type HookOutcome,
  type RenderedHookOutput,
} from "../types.ts";

function jsonOut(obj: Record<string, unknown>, stderr = ""): RenderedHookOutput {
  return {
    stdout: `${JSON.stringify(obj)}\n`,
    stderr,
    exitCode: 0,
  };
}

function renderPreToolCc(outcome: HookOutcome): RenderedHookOutput {
  switch (outcome.decision) {
    case "allow":
      return { stdout: "", stderr: "", exitCode: 0 };
    case "deny":
      return jsonOut({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: outcome.reason,
        },
      });
    case "ask":
      return jsonOut({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "ask",
          permissionDecisionReason: outcome.reason,
        },
      });
    case "allow-with-notice":
      return jsonOut({
        systemMessage: outcome.notice,
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          additionalContext: outcome.notice,
        },
      });
    case "block":
      return jsonOut({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: outcome.reason,
        },
      });
    case "overwrite-result":
      return { stdout: "", stderr: "", exitCode: 0 };
  }
}

/**
 * Render Codex PreToolUse output per `codex_hooks.md`.
 * Status: pending live-machine verification (G2 6.1).
 * Never emits `permissionDecision: "ask"`, `continue`, `stopReason`, or `suppressOutput`.
 */
function renderPreToolCodex(outcome: HookOutcome): RenderedHookOutput {
  switch (outcome.decision) {
    case "allow":
      return { stdout: "", stderr: "", exitCode: 0 };
    case "deny":
      return jsonOut({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: outcome.reason,
        },
      });
    case "ask":
      // Defensive downgrade: Codex does not support `ask` on PreToolUse (codex_hooks.md:841-843).
      return jsonOut({
        systemMessage: outcome.reason,
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          additionalContext: outcome.reason,
        },
      });
    case "allow-with-notice":
      return jsonOut({
        systemMessage: outcome.notice,
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          additionalContext: outcome.notice,
        },
      });
    case "block":
      return jsonOut({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: outcome.reason,
        },
      });
    case "overwrite-result":
      return { stdout: "", stderr: "", exitCode: 0 };
  }
}

/**
 * Render Antigravity PreToolUse output (G2 1.3 & 3.5).
 * Every path emits an explicit `decision` (`"allow"` or `"deny"`) — never `{}`, never `"ask"`.
 */
function renderPreToolAgy(outcome: HookOutcome): RenderedHookOutput {
  switch (outcome.decision) {
    case "allow":
      return jsonOut({ decision: "allow" });
    case "deny":
      return jsonOut({ decision: "deny", reason: outcome.reason });
    case "ask":
      // Defensive downgrade: agy `ask`/`force_ask` are unreliable across permission modes (G2 3.5).
      return jsonOut({ decision: "allow", reason: outcome.reason });
    case "allow-with-notice":
      return jsonOut({ decision: "allow", reason: outcome.notice });
    case "block":
      return jsonOut({ decision: "deny", reason: outcome.reason });
    case "overwrite-result":
      return jsonOut({ decision: "allow" });
  }
}

function renderStopOutput(agent: AgentKind, outcome: HookOutcome): RenderedHookOutput {
  if (agent === "agy") {
    if (outcome.decision === "block") {
      return jsonOut({ decision: "continue", reason: outcome.reason });
    }
    if (outcome.decision === "allow-with-notice") {
      return jsonOut({}, `${outcome.notice}\n`);
    }
    return jsonOut({});
  }

  // cc (G2 verified) and codex (documented, pending live verification)
  if (outcome.decision === "block") {
    return jsonOut({ decision: "block", reason: outcome.reason });
  }
  if (outcome.decision === "allow-with-notice") {
    return jsonOut({ systemMessage: outcome.notice });
  }
  return { stdout: "", stderr: "", exitCode: 0 };
}

function renderPostToolOutput(agent: AgentKind, outcome: HookOutcome): RenderedHookOutput {
  if (agent === "agy") {
    if (outcome.decision === "overwrite-result") {
      return jsonOut({ overwriteResult: outcome.overwriteResult });
    }
    if (outcome.decision === "allow-with-notice") {
      return jsonOut({}, `${outcome.notice}\n`);
    }
    return jsonOut({});
  }

  if (outcome.decision === "allow-with-notice") {
    return jsonOut({
      systemMessage: outcome.notice,
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        additionalContext: outcome.notice,
      },
    });
  }
  return { stdout: "", stderr: "", exitCode: 0 };
}

function renderSessionOrPreInvocationOutput(
  agent: AgentKind,
  event: "session-start" | "pre-invocation",
  outcome: HookOutcome,
): RenderedHookOutput {
  if (agent === "agy") {
    if (outcome.decision === "allow-with-notice") {
      return jsonOut({
        injectSteps: [{ systemMessage: { systemMessage: outcome.notice } }],
      });
    }
    return jsonOut({});
  }

  if (outcome.decision === "allow-with-notice") {
    if (event === "session-start") {
      return jsonOut({
        systemMessage: outcome.notice,
        hookSpecificOutput: {
          hookEventName: "SessionStart",
          additionalContext: outcome.notice,
        },
      });
    }
    return jsonOut({ systemMessage: outcome.notice });
  }
  return { stdout: "", stderr: "", exitCode: 0 };
}

export function renderHookOutput(
  agent: AgentKind,
  event: HookEventKind,
  outcome: HookOutcome,
): RenderedHookOutput {
  if (event === "pre-bash" || event === "pre-edit") {
    switch (agent) {
      case "cc":
        return renderPreToolCc(outcome);
      case "codex":
        return renderPreToolCodex(outcome);
      case "agy":
        return renderPreToolAgy(outcome);
    }
  }

  if (event === "stop") return renderStopOutput(agent, outcome);
  if (event === "post-tool") return renderPostToolOutput(agent, outcome);
  return renderSessionOrPreInvocationOutput(agent, event, outcome);
}

/**
 * Build the fail-closed (PreToolUse) or fail-open-with-notice (Stop/PostToolUse/SessionStart/PreInvocation)
 * output for hook errors (Plan 1.2 & 2.4.3).
 */
export function renderHookErrorOutput(
  agent: AgentKind,
  event: HookEventKind,
  detail: string,
): RenderedHookOutput {
  if (isPreToolEvent(event)) {
    const reason = `od-harness hook error (${event}): ${detail}; command blocked.`;
    return renderHookOutput(agent, event, {
      decision: "deny",
      reason,
      ruleId: "hook-error",
    });
  }

  const notice = `od-harness hook warning (${event}): ${detail}; skipped so the agent is not blocked.`;
  return renderHookOutput(agent, event, {
    decision: "allow-with-notice",
    notice,
    ruleId: "hook-error",
  });
}

/**
 * Fallback output when `agent` or `event` itself is unrecognized (Plan 2.4.3).
 * Uses fail-closed exit code 2 + stderr when the agent is unknown, or an explicit agent deny
 * when the agent is known.
 */
export function renderUnknownRouteError(agent: string, event: string): RenderedHookOutput {
  const detail = `od-harness hook error: unknown agent '${agent}' or event '${event}'; blocked fail-closed.`;
  if (agent === "cc") {
    return renderPreToolCc({ decision: "deny", reason: detail, ruleId: "hook-error" });
  }
  if (agent === "codex") {
    return renderPreToolCodex({ decision: "deny", reason: detail, ruleId: "hook-error" });
  }
  if (agent === "agy") {
    return renderPreToolAgy({ decision: "deny", reason: detail, ruleId: "hook-error" });
  }
  return {
    stdout: "",
    stderr: `${detail}\n`,
    exitCode: 2,
  };
}
