// Build a rule verdict with the per-agent decision from the rule table (Plan 2.1.2).
import type { HookEvalContext, RuleVerdict } from "../types.ts";
import { RULE_TABLE, getRuleDecision } from "./data.ts";

export function makeVerdict(
  ruleId: string,
  ctx: HookEvalContext,
  reason: string,
  extra?: {
    /** Only a known local quality finding may opt in, never a whole mixed-purpose rule. */
    readonly advisory?: boolean;
    readonly opaqueFallback?: boolean;
    readonly logNotice?: string;
  },
): RuleVerdict {
  const def = RULE_TABLE[ruleId];
  // Convert before ranking so a notice cannot mask a denial in the same command or patch.
  const advisory = ctx.config?.mode === "advisory" && extra?.advisory;
  return {
    ruleId,
    row: def?.row ?? "?",
    decision: advisory ? "allow-with-notice" : getRuleDecision(ruleId, ctx.agent),
    reason: advisory ? `Advisory (${ruleId}). Default policy: ${reason}` : reason,
    ...(extra?.opaqueFallback ? { opaqueFallback: true } : {}),
    ...(extra?.logNotice ? { logNotice: extra.logNotice } : {}),
  };
}
