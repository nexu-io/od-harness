// Structured `gh` CLI policy evaluator (Plan 2.1.2 rows 9, 10, 11, 11b, 12, 13 & 2.1.4(d)).
import type { AnalyzedCommand, ResolvedArg } from "../shell/types.ts";
import type { HookEvalContext, RuleVerdict } from "../types.ts";
import { SENSITIVE_GRAPHQL_MUTATIONS, SENSITIVE_REST_ENDPOINTS, mayBeReleaseTag } from "./data.ts";
import { checkMessage } from "./attribution.ts";
import { evaluateOpaqueKeywordFallback } from "./opaque.ts";
import { makeVerdict } from "./verdict.ts";
import { hasBoolFlag, literalPrefix, readOption } from "./gh-options.ts";
import { apiMayWrite, isAmbiguousOption } from "./gh-ambiguous.ts";

const RELEASE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-n",
  "--notes",
  "-F",
  "--notes-file",
  "-t",
  "--title",
  "--target",
  "--discussion-category",
  "--notes-start-tag",
  "-R",
  "--repo",
]);

function stripGraphqlComments(query: string): string {
  let quote: '"' | '"""' | null = null;
  let start = 0;
  let clean = "";
  for (let i = 0; i < query.length; i++) {
    if (quote !== null) {
      if (quote === '"' && query[i] === "\\") i++;
      else if (quote === '"""' && query.startsWith('\\"""', i)) i += 3;
      else if (query.startsWith(quote, i)) {
        i += quote.length - 1;
        quote = null;
      }
    } else if (query[i] === '"') {
      quote = query.startsWith('"""', i) ? '"""' : '"';
      i += quote.length - 1;
    } else if (query[i] === "#") {
      clean += query.slice(start, i);
      while (i < query.length && query[i] !== "\n" && query[i] !== "\r") i++;
      start = i;
    }
  }
  return clean + query.slice(start);
}

function isSensitiveGraphqlMutation(clean: string): boolean {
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

const API_VALUE_FLAGS = new Set([
  "-X",
  "--method",
  "--input",
  "-f",
  "-F",
  "--field",
  "--raw-field",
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

function isGraphqlPath(endpoint: string): boolean {
  return /(?:^|\/)graphql(?:\?|$)/i.test(endpoint);
}

function evaluateGhApi(
  args: readonly ResolvedArg[],
  start: number,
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

  for (let i = start; i < args.length; i++) {
    const arg = args[i];
    if (!arg) continue;
    const option = readOption(args, i, API_VALUE_FLAGS, "i");
    if (!option) {
      const prefix = literalPrefix(arg);
      if (!prefix.startsWith("-")) positionals.push(arg);
      else if (/bypass/i.test(prefix)) hasBypassParam = true;
      continue;
    }

    const { flag, value } = option;
    i = option.last;
    if (flag === "-X" || flag === "--method") {
      method = value?.toUpperCase() ?? "UNKNOWN";
    } else if (flag === "--input") {
      hasInput = true;
      graphqlQueryUnreadable = true;
    } else if (flag === "-f" || flag === "-F" || flag === "--field" || flag === "--raw-field") {
      hasWriteField = true;
      const field = option.prefix;
      if (/\bbypass/i.test(field) || (value === null && /\bbypass/i.test(args[i]?.raw ?? ""))) {
        hasBypassParam = true;
      }
      if (field.startsWith("query=")) {
        const query = value?.slice(6);
        if (query === undefined || query.startsWith("@")) graphqlQueryUnreadable = true;
        else graphqlQuery = query;
      }
    }
  }

  const endpointArg = positionals[0];
  const endpoint = endpointArg?.value ?? endpointArg?.raw ?? "";
  const isGraphql = isGraphqlPath(endpoint);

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
    } else if (graphqlQuery !== null) {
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
): { sub: string; subIdx: number; action: string | null; actionIdx: number } | "dynamic" | null {
  let sub: string | null = null;
  let subIdx = -1;
  let action: string | null = null;
  let actionIdx = -1;

  for (let i = 0; i < args.length; i++) {
    const option = readOption(args, i, GH_TOP_VALUE_FLAGS);
    if (option) {
      i = option.last;
      continue;
    }
    const v = args[i]?.value;
    if (v === null || v === undefined) return "dynamic";
    if (!v) continue;
    if (v === "--") break;
    if (v.startsWith("-")) continue;
    if (sub === null) {
      sub = v;
      subIdx = i;
      if (sub === "api") break;
    } else {
      action = v;
      actionIdx = i;
      break;
    }
  }

  return sub === null ? null : { sub, subIdx, action, actionIdx };
}

function isGatedInvocation(sub: string, action: string | null): boolean {
  if (sub === "pr") return ["create", "edit", "merge", "review"].includes(action ?? "");
  if (sub === "release") return action === "create";
  if (sub === "workflow") return action === "run";
  if (sub === "run") return action === "rerun";
  return false;
}

// Words after an option that may shift the command position. Only gated verbs and flags
// count, so read-only commands such as gh -q"$Q" release list stay allowed.
const GATED_WORDS = /^(?:merge|review|create|edit|rerun|--(?:admin|approve|bypass)\S*)$/i;

function mayRunGated(args: readonly ResolvedArg[], from: number): boolean {
  for (let i = from; i < args.length; i++) {
    const word = literalPrefix(args[i]);
    if (GATED_WORDS.test(word)) return true;
    if (word === "api" && apiMayWrite(args, i + 1)) return true;
    if (word === "workflow" && args.slice(i + 1).some((arg) => arg.value === "run")) return true;
  }
  return false;
}

const REVIEW_VALUE_FLAGS = new Set(["-b", "--body", "-F", "--body-file", "-R", "--repo"]);
const MERGE_VALUE_FLAGS = new Set([
  ...REVIEW_VALUE_FLAGS,
  "-t",
  "--subject",
  "-A",
  "--author-email",
  "--match-head-commit",
]);

export function evaluateGhCommand(cmd: AnalyzedCommand, ctx: HookEvalContext): RuleVerdict[] {
  const verdicts: RuleVerdict[] = [];
  const args = cmd.args;
  const parsed = extractGhSubAndAction(args);
  if (parsed === "dynamic") {
    evaluateOpaqueKeywordFallback(cmd.rawCommand, "dynamic gh subcommand", ctx, verdicts);
    return verdicts;
  }
  if (!parsed) return verdicts;
  const { sub, subIdx, action, actionIdx } = parsed;

  // An option value glued to an expansion that may be empty (-t"$T", -X"$M") may instead
  // take the next word. Which word is not modeled: a gated invocation is denied with a hint.
  const ambiguous = args.findIndex(isAmbiguousOption);
  if (ambiguous >= 0) {
    // Before the subcommand or its action (gh -t"$T" xyz pr merge), an ambiguous option
    // makes the command position unknown, so any later gated verb or flag counts.
    const commandAt = actionIdx >= 0 ? actionIdx : subIdx;
    const shifting = args.findIndex((arg, i) => i < commandAt && isAmbiguousOption(arg));
    const gated =
      shifting >= 0
        ? mayRunGated(args, shifting + 1)
        : isGatedInvocation(sub, action) || (sub === "api" && apiMayWrite(args, subIdx + 1));
    if (gated) {
      const word = literalPrefix(args[ambiguous]);
      verdicts.push(
        makeVerdict(
          "gh-ambiguous-option",
          ctx,
          `\`${word}\` glues an option value to a shell expansion that may be empty, so \`gh\` may read the next word as its value instead. Use the long form \`--flag=value\` or a literal value.`,
        ),
      );
      return verdicts;
    }
  }

  // Global check for explicit bypass flags on any `gh` command (Row 11)
  if (args.some((a) => /^--bypass/i.test(literalPrefix(a)))) {
    verdicts.push(
      makeVerdict("gh-bypass-rules", ctx, "Using a `--bypass*` flag with `gh` is denied."),
    );
  }

  if (sub === "pr") {
    if (action === "create" || action === "edit")
      checkMessage(
        "pr",
        args.slice(subIdx + 1),
        cmd.cwdUnknown ? null : cmd.cwd,
        cmd.messageInput,
        ctx,
        verdicts,
      );
    if (action === "merge") {
      const isAdmin = hasBoolFlag(args, {
        long: "--admin",
        bools: "dmrs",
        values: MERGE_VALUE_FLAGS,
      });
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
      const isApprove = hasBoolFlag(args, {
        long: "--approve",
        short: "-a",
        bools: "cr",
        values: REVIEW_VALUE_FLAGS,
      });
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
    evaluateGhApi(args, subIdx + 1, ctx, verdicts);
    return verdicts;
  }

  if (sub === "release" && action === "create") {
    // The first operand is the tag; `gh release create` creates it on the remote when missing (row 9).
    for (let i = parsed.actionIdx + 1; i < args.length; i++) {
      // Draft and prerelease can precede a value flag in a cluster such as -dn.
      const option = readOption(args, i, RELEASE_VALUE_FLAGS, "dp");
      if (option) {
        i = option.last;
        continue;
      }
      const tag = args[i];
      if (!tag || literalPrefix(tag).startsWith("-")) continue;
      if (mayBeReleaseTag(tag.value, tag.segments?.[0])) {
        verdicts.push(
          makeVerdict(
            "publish-or-tag",
            ctx,
            `Creating release tag '${tag.value ?? tag.raw}' with \`gh release create\` publishes a release and is denied.`,
          ),
        );
      }
      break;
    }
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
