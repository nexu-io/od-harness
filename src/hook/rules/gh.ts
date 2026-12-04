// Structured `gh` CLI policy evaluator (Plan 2.1.2 rows 10, 11, 12, 13 & 2.1.4(d)).
import type { AnalyzedCommand, ResolvedArg } from "../shell/types.ts";
import type { HookEvalContext, RuleVerdict } from "../types.ts";
import {
  RULE_TABLE,
  SENSITIVE_GRAPHQL_MUTATIONS,
  SENSITIVE_REST_ENDPOINTS,
  getRuleDecision,
} from "./data.ts";

function makeVerdict(ruleId: string, ctx: HookEvalContext, reason: string): RuleVerdict {
  const def = RULE_TABLE[ruleId];
  return {
    ruleId,
    row: def?.row ?? "?",
    decision: getRuleDecision(ruleId, ctx.agent),
    reason,
  };
}

function stripGraphqlComments(query: string): string {
  return query.replace(/#[^\n]*/g, "");
}

function isSensitiveGraphqlMutation(queryText: string): boolean {
  const clean = stripGraphqlComments(queryText);
  for (const re of SENSITIVE_GRAPHQL_MUTATIONS) {
    if (re.test(clean)) return true;
  }
  // `addPullRequestReview` with `APPROVE`
  if (/\baddPullRequestReview\b/.test(clean) && /\bAPPROVE\b/.test(clean)) {
    return true;
  }
  return false;
}

function isSensitiveRestEndpoint(endpoint: string): boolean {
  const clean = endpoint.replace(/^\/+/, "");
  return SENSITIVE_REST_ENDPOINTS.some((re) => re.test(clean));
}

function evaluateGhApi(
  args: readonly ResolvedArg[],
  ctx: HookEvalContext,
  verdicts: RuleVerdict[],
): void {
  let method: string | null = null;
  let hasWriteField = false;
  let hasInput = false;
  let graphqlQuery: string | null = null;
  let graphqlQueryUnreadable = false;
  let hasBypassParam = false;
  const positionals: ResolvedArg[] = [];

  const valueFlags = new Set([
    "-H",
    "--header",
    "--hostname",
    "--cache",
    "-q",
    "--jq",
    "-t",
    "--template",
    "--preview",
    "-p",
  ]);

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const v = a?.value;
    if (!a) continue;

    if (v === "-X" || v === "--method") {
      method = args[i + 1]?.value?.toUpperCase() ?? "UNKNOWN";
      i++;
      continue;
    }
    if (v?.startsWith("-X") && v.length > 2) {
      method = v.slice(2).toUpperCase();
      continue;
    }
    if (v?.startsWith("--method=")) {
      method = v.slice("--method=".length).toUpperCase();
      continue;
    }
    if (v === "--input") {
      hasInput = true;
      graphqlQueryUnreadable = true;
      i++;
      continue;
    }
    if (v?.startsWith("--input=")) {
      hasInput = true;
      graphqlQueryUnreadable = true;
      continue;
    }
    if (v === "-f" || v === "-F" || v === "--field" || v === "--raw-field") {
      hasWriteField = true;
      const fieldArg = args[i + 1];
      if (fieldArg) {
        const text = fieldArg.value ?? fieldArg.raw;
        if (/\bbypass/i.test(text)) hasBypassParam = true;
        if (text.startsWith("query=")) {
          const val = fieldArg.isStatic && fieldArg.value !== null ? fieldArg.value.slice(6) : null;
          if (val === null || val.startsWith("@")) {
            graphqlQueryUnreadable = true;
          } else {
            graphqlQuery = val;
          }
        }
      }
      i++;
      continue;
    }
    if (
      v?.startsWith("--field=") ||
      v?.startsWith("--raw-field=") ||
      (v?.startsWith("-f") && v.length > 2) ||
      (v?.startsWith("-F") && v.length > 2)
    ) {
      hasWriteField = true;
      const eq = v.indexOf("=");
      const text = v.startsWith("--") ? v.slice(eq + 1) : v.slice(2);
      if (/\bbypass/i.test(text)) hasBypassParam = true;
      if (text.startsWith("query=")) {
        const val = a.isStatic ? text.slice(6) : null;
        if (val === null || val.startsWith("@")) {
          graphqlQueryUnreadable = true;
        } else {
          graphqlQuery = val;
        }
      }
      continue;
    }
    if (v && valueFlags.has(v)) {
      i++;
      continue;
    }
    if (v?.startsWith("-")) {
      if (/bypass/i.test(v)) hasBypassParam = true;
      continue;
    }
    positionals.push(a);
  }

  const endpointArg = positionals[0];
  const endpoint = endpointArg?.value ?? endpointArg?.raw ?? "";
  const isGraphql = /(?:^|\/)graphql(?:\?|$)/i.test(endpoint);

  if (hasBypassParam) {
    verdicts.push(
      makeVerdict("gh-bypass-rules", ctx, "`gh api` request with bypass parameters is denied."),
    );
    return;
  }

  if (isGraphql) {
    // Check GraphQL query text (Plan 2.1.4(d))
    if (graphqlQueryUnreadable || (graphqlQuery === null && (hasInput || hasWriteField))) {
      verdicts.push(
        makeVerdict(
          "gh-api-write",
          ctx,
          "`gh api graphql` with an unreadable or external query (`@file`, `--input`, or dynamic variable) is treated as a write operation.",
        ),
      );
      return;
    }
    if (graphqlQuery !== null) {
      const clean = stripGraphqlComments(graphqlQuery);
      if (/\bmutation\b/.test(clean)) {
        if (isSensitiveGraphqlMutation(clean)) {
          verdicts.push(
            makeVerdict(
              "gh-api-sensitive",
              ctx,
              "Sensitive GraphQL mutation (merge, branch/ref, review approval, or protection/ruleset change) via `gh api graphql` is denied.",
            ),
          );
        } else {
          verdicts.push(
            makeVerdict(
              "gh-api-write",
              ctx,
              "GraphQL mutation via `gh api graphql` modifies remote state.",
            ),
          );
        }
      }
    }
    return;
  }

  // REST `gh api`
  const explicitGet = method === "GET" || method === "HEAD" || method === "OPTIONS";
  const isWrite =
    (method !== null && !explicitGet) || (!explicitGet && (hasWriteField || hasInput));

  if (!isWrite) return;

  if (isSensitiveRestEndpoint(endpoint)) {
    verdicts.push(
      makeVerdict(
        "gh-api-sensitive",
        ctx,
        `Write operation via \`gh api\` against sensitive endpoint '${endpoint}' is denied.`,
      ),
    );
    return;
  }

  verdicts.push(
    makeVerdict(
      "gh-api-write",
      ctx,
      `Write operation via \`gh api\` (${method ?? "POST"} ${endpoint}) modifies remote GitHub state.`,
    ),
  );
}

const GH_TOP_VALUE_FLAGS = new Set([
  "-R",
  "--repo",
  "-H",
  "--hostname",
  "-q",
  "--jq",
  "-t",
  "--template",
  "--format",
]);

function extractGhSubAndAction(
  args: readonly ResolvedArg[],
): { sub: string; subIdx: number; action: string | null } | null {
  let sub: string | null = null;
  let subIdx = -1;
  let action: string | null = null;

  for (let i = 0; i < args.length; i++) {
    const v = args[i]?.value;
    if (!v) continue;
    if (v === "--") break;
    if (GH_TOP_VALUE_FLAGS.has(v)) {
      i++;
      continue;
    }
    if (v.startsWith("-")) continue;
    if (sub === null) {
      sub = v;
      subIdx = i;
      if (sub === "api") break;
    } else {
      action = v;
      break;
    }
  }

  return sub === null ? null : { sub, subIdx, action };
}

export function evaluateGhCommand(cmd: AnalyzedCommand, ctx: HookEvalContext): RuleVerdict[] {
  const verdicts: RuleVerdict[] = [];
  const args = cmd.args;
  const parsed = extractGhSubAndAction(args);
  if (!parsed) return verdicts;
  const { sub, subIdx, action } = parsed;

  // Global check for explicit bypass flags on any `gh` command (Row 11)
  if (args.some((a) => a.value !== null && /^--bypass/i.test(a.value))) {
    verdicts.push(
      makeVerdict("gh-bypass-rules", ctx, "Using a `--bypass*` flag with `gh` is denied."),
    );
  }

  if (sub === "pr") {
    if (action === "merge") {
      const isAdmin = args.some((a) => a.value === "--admin");
      if (isAdmin) {
        verdicts.push(
          makeVerdict(
            "gh-bypass-rules",
            ctx,
            "`gh pr merge --admin` bypasses branch protection and is denied.",
          ),
        );
      } else {
        verdicts.push(
          makeVerdict(
            "gh-pr-merge",
            ctx,
            "Merging a pull request (`gh pr merge`) is gated by repository policy.",
          ),
        );
      }
      return verdicts;
    }

    if (action === "review") {
      const isApprove = args.some((a) => a.value === "--approve" || a.value === "-a");
      if (isApprove) {
        verdicts.push(
          makeVerdict(
            "gh-pr-merge",
            ctx,
            "Approving a pull request (`gh pr review --approve`) is gated by repository policy.",
          ),
        );
      }
      return verdicts;
    }
  }

  if (sub === "api") {
    evaluateGhApi(args.slice(subIdx + 1), ctx, verdicts);
    return verdicts;
  }

  if (sub === "workflow" && action === "run") {
    verdicts.push(
      makeVerdict(
        "gh-workflow-run",
        ctx,
        "Triggering a GitHub Actions workflow (`gh workflow run`) is gated by repository policy.",
      ),
    );
    return verdicts;
  }

  if (sub === "run" && action === "rerun") {
    verdicts.push(
      makeVerdict(
        "gh-workflow-run",
        ctx,
        "Rerunning a GitHub Actions workflow (`gh run rerun`) is gated by repository policy.",
      ),
    );
    return verdicts;
  }

  return verdicts;
}
