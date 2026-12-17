// Structured `gh` CLI policy evaluator (Plan 2.1.2 rows 9, 10, 11, 12, 13 & 2.1.4(d)).
import type { AnalyzedCommand, ResolvedArg } from "../shell/types.ts";
import type { HookEvalContext, RuleVerdict } from "../types.ts";
import { SENSITIVE_GRAPHQL_MUTATIONS, SENSITIVE_REST_ENDPOINTS, mayBeReleaseTag } from "./data.ts";
import { checkMessage } from "./attribution.ts";
import { evaluateOpaqueKeywordFallback } from "./opaque.ts";
import { makeVerdict } from "./verdict.ts";

const FALSE_BOOL_VALUES: ReadonlySet<string> = new Set(["false", "f", "0"]);

// The shell resolver coalesces adjacent literal pieces, even across quotes. An unknown
// suffix makes the whole value null, but the literal option name remains usable.
function literalPrefix(arg: ResolvedArg | undefined): string {
  return arg?.value ?? arg?.segments?.[0] ?? "";
}

function hasBoolFlag(args: readonly ResolvedArg[], long: string, short?: string): boolean {
  return args.some((arg) => {
    if (arg.value === long || (short !== undefined && arg.value === short)) return true;
    const prefix = literalPrefix(arg);
    const flag = [long, short].find((name) => name && prefix.startsWith(`${name}=`));
    if (!flag) return false;
    // Only a fully resolved false value can opt out of the flag's policy.
    return (
      arg.value === null || !FALSE_BOOL_VALUES.has(arg.value.slice(flag.length + 1).toLowerCase())
    );
  });
}

// A bare static flag consumes the next word. In -X"$METHOD" the prefix alone
// looks bare, but consuming the next word would hide the endpoint.
function readOption(args: readonly ResolvedArg[], index: number, flags: ReadonlySet<string>) {
  const arg = args[index];
  const prefix = literalPrefix(arg);
  if (!arg || !prefix.startsWith("-")) return null;
  const long = prefix.startsWith("--");
  const eq = prefix.indexOf("=");
  const flag = long ? prefix.slice(0, eq < 0 ? prefix.length : eq) : prefix.slice(0, 2);
  if (!flags.has(flag)) return null;

  const detached = arg.value === flag;
  if (long && !detached && eq < 0) return null;
  const last = detached ? index + 1 : index;
  const operand = args[last];
  const offset = detached ? 0 : eq === flag.length ? eq + 1 : flag.length;
  return {
    flag,
    last,
    value: operand?.value?.slice(offset) ?? null,
    prefix: literalPrefix(operand).slice(offset),
  };
}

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

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg) continue;
    const option = readOption(args, i, API_VALUE_FLAGS);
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

export function evaluateGhCommand(cmd: AnalyzedCommand, ctx: HookEvalContext): RuleVerdict[] {
  const verdicts: RuleVerdict[] = [];
  const args = cmd.args;
  const parsed = extractGhSubAndAction(args);
  if (parsed === "dynamic") {
    evaluateOpaqueKeywordFallback(cmd.rawCommand, "dynamic gh subcommand", ctx, verdicts);
    return verdicts;
  }
  if (!parsed) return verdicts;
  const { sub, subIdx, action } = parsed;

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
      const isAdmin = hasBoolFlag(args, "--admin");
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
      const isApprove = hasBoolFlag(args, "--approve", "-a");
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

  if (sub === "release" && action === "create") {
    // The first operand is the tag; `gh release create` creates it on the remote when missing (row 9).
    for (let i = parsed.actionIdx + 1; i < args.length; i++) {
      const option = readOption(args, i, RELEASE_VALUE_FLAGS);
      if (option) {
        i = option.last;
        continue;
      }
      const tag = args[i];
      // Draft and prerelease can precede a value flag in a cluster such as -dn.
      if (tag?.value && /^-[dp]+[nFtR]$/.test(tag.value)) {
        i++;
        continue;
      }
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
