// Build a rule verdict with the per-agent decision from the rule table (Plan 2.1.2).
import type { HookEvalContext, RuleVerdict } from "../types.ts";
import { RULE_TABLE, getRuleDecision } from "./data.ts";

export function makeVerdict(
  ruleId: string,
  ctx: HookEvalContext,
  reason: string,
  extra?: { readonly opaqueFallback?: boolean; readonly logNotice?: string },
): RuleVerdict {
  const def = RULE_TABLE[ruleId];
  return {
    ruleId,
    row: def?.row ?? "?",
    decision: getRuleDecision(ruleId, ctx.agent),
    reason,
    ...(extra?.opaqueFallback ? { opaqueFallback: true } : {}),
    ...(extra?.logNotice ? { logNotice: extra.logNotice } : {}),
  };
}
