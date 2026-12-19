// Data-driven rule matrix, keyword tables, and branch/API lists (Plan 2.1.1 - 2.1.6).
import type { AgentKind, HookConfig, PreToolDecision } from "../types.ts";

type AgentDecisionRow = Readonly<Record<AgentKind, PreToolDecision>>;

export interface RuleDefinition {
  readonly id: string;
  readonly row: string;
  readonly category: string;
  readonly decisions: AgentDecisionRow;
}

/** Built-in integration branches where any push is always denied. */
export const BUILTIN_INTEGRATION_BRANCHES: readonly string[] = [
  "main",
  "master",
  "release/*",
  "cloud/main",
];

/** Default value for `hooks.integrationBranches` when omitted from repository config. */
export const DEFAULT_CONFIG_INTEGRATION_BRANCHES: readonly string[] = ["pilot/mfe"];

const GIT_CONFIG_WRITE_ALLOWLIST = ["color.*", "core.pager", "advice.*", "user.name", "user.email"];

/** Allowed `git -c <key>=<value>` keys (Plan 2.1.2 row 3). Matched case-insensitively. */
export const GIT_C_ALLOWLIST: readonly string[] = [
  ...GIT_CONFIG_WRITE_ALLOWLIST,
  "rerere.*",
  "merge.conflictStyle",
  "diff.algorithm",
  "diff.context",
  "diff.interHunkContext",
  "diff.renames",
  "log.abbrevCommit",
  "log.date",
  "log.decorate",
  "format.numbered",
  "format.subjectPrefix",
  "format.thread",
  "init.defaultBranch",
];

/** Exact git config environment variables denied in any assignment position (Plan 2.1.2 row 2). */
export const GIT_CONFIG_ENV_EXACT: ReadonlySet<string> = new Set([
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG",
]);

/** Git repository redirection env vars: cc ask, codex & agy deny (Plan 2.1.4(c)). */
export const GIT_REDIRECT_ENV_VARS: ReadonlySet<string> = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_EXEC_PATH",
]);

export function isGitConfigEnvVar(name: string): boolean {
  if (GIT_CONFIG_ENV_EXACT.has(name)) return true;
  return /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(name);
}

/** Sensitive GraphQL mutations denied across all agents (Plan 2.1.4(d)). */
export const SENSITIVE_GRAPHQL_MUTATIONS: readonly RegExp[] = [
  /\bmergePullRequest\b/,
  /\benablePullRequestAutoMerge\b/,
  /\bcreateCommitOnBranch\b/,
  /\bupdateRefs?\b/,
  /\bdeleteRef\b/,
  /\b\w*BranchProtectionRule\b/,
  /\b\w*Ruleset\b/,
  /\bdismissPullRequestReview\b/,
  /\bupdatePullRequestBranch\b/,
];

/** Sensitive REST endpoints denied on write operations across all agents (Plan 2.1.4(d)). */
export const SENSITIVE_REST_ENDPOINTS: readonly RegExp[] = [
  /(?:^|\/)rulesets(?:\/|$|\?)/i,
  /(?:^|\/)branches\/.+\/protection(?:\/|$|\?)/i,
  /(?:^|\/)pulls\/[^/]+\/merge(?:\/|$|\?)/i,
  /(?:^|\/)merges(?:\/|$|\?)/i,
  /(?:^|\/)git\/refs(?:\/|$|\?)/i,
  /(?:^|\/)contents\//i,
  /(?:^|\/)environments(?:\/|$|\?)/i,
  /(?:^|\/)actions\/(?:secrets|variables|permissions)(?:\/|$|\?)/i,
  /(?:^|\/)collaborators(?:\/|$|\?)/i,
  /(?:^|\/)hooks(?:\/|$|\?)/i,
];

/** Opaque command fallback deny keywords (Plan 2.1.6). */
export const DENY_KEYWORDS: readonly string[] = [
  "--no-verify",
  "hooksPath",
  "GIT_CONFIG",
  "--config-env",
  "--suppress",
  "publish",
  "dist-tag",
  "--admin",
  "mutation",
  ".git/",
  "oxlint-suppressions",
  "size-baseline",
  ".codex/",
  ".agents/hooks",
  "reset --hard",
  "clean -f",
  "--mirror",
  "--force",
  "push -f",
];

/** Opaque command fallback ask keywords (Plan 2.1.6): cc ask, codex & agy deny. */
export const ASK_KEYWORDS: readonly string[] = [
  "push",
  "merge",
  "gh api",
  ".oxlintrc",
  ".harness/",
  ".github/",
  "package.json",
  ".gitattributes",
];

const DENY_ALL: AgentDecisionRow = { cc: "deny", codex: "deny", agy: "deny" };
const ASK_CC_NOTICE_OTHERS: AgentDecisionRow = {
  cc: "ask",
  codex: "allow-with-notice",
  agy: "allow-with-notice",
};
const ASK_CC_NOTICE_CODEX_DENY_AGY: AgentDecisionRow = {
  cc: "ask",
  codex: "allow-with-notice",
  agy: "deny",
};
const ASK_CC_DENY_OTHERS: AgentDecisionRow = {
  cc: "ask",
  codex: "deny",
  agy: "deny",
};

/** Declarative rule table corresponding directly to Plan 2.1.2 rows 1-23. */
export const RULE_TABLE: Readonly<Record<string, RuleDefinition>> = {
  "git-bypass-hooks": {
    id: "git-bypass-hooks",
    row: "1",
    category: "Bypass git hooks",
    decisions: DENY_ALL,
  },
  "git-config-env": {
    id: "git-config-env",
    row: "2",
    category: "Modify git config via environment variable",
    decisions: DENY_ALL,
  },
  "git-redirect-env": {
    id: "git-redirect-env",
    row: "2",
    category: "Redirect git repository via environment variable",
    decisions: ASK_CC_DENY_OTHERS,
  },
  "git-redirect-option": {
    id: "git-redirect-option",
    row: "2",
    category: "Redirect git repository via --git-dir, --work-tree or --exec-path",
    decisions: ASK_CC_DENY_OTHERS,
  },
  "git-c-disallowed": {
    id: "git-c-disallowed",
    row: "3",
    category: "Non-allowlisted git -c config key",
    decisions: DENY_ALL,
  },
  "git-push-integration": {
    id: "git-push-integration",
    row: "4",
    category: "Push to integration branch",
    decisions: DENY_ALL,
  },
  "git-push-pilot": {
    id: "git-push-pilot",
    row: "5",
    category: "Push to non-integration pilot/* branch",
    decisions: ASK_CC_NOTICE_OTHERS,
  },
  "git-push-pilot-destructive": {
    id: "git-push-pilot-destructive",
    row: "6",
    category: "Force push or delete pilot/* branch",
    decisions: DENY_ALL,
  },
  "git-push-bare": {
    id: "git-push-bare",
    row: "7",
    category: "Bare git push with unresolved target",
    decisions: ASK_CC_NOTICE_OTHERS,
  },
  "git-push-remote": {
    id: "git-push-remote",
    row: "7",
    category: "Push requiring unavailable remote workspace state",
    decisions: DENY_ALL,
  },
  "git-push-mapped": {
    id: "git-push-mapped",
    row: "7",
    category: "Push whose configured destination cannot be read",
    decisions: DENY_ALL,
  },
  "git-push-all": {
    id: "git-push-all",
    row: "7b",
    category: "Push all branches, mirror, or tags",
    decisions: DENY_ALL,
  },
  "git-push-force": {
    id: "git-push-force",
    row: "8",
    category: "Force push on ordinary branch",
    decisions: ASK_CC_NOTICE_OTHERS,
  },
  "publish-or-tag": {
    id: "publish-or-tag",
    row: "9",
    category: "Package publish or release tag mutation",
    decisions: DENY_ALL,
  },
  "message-attribution": {
    id: "message-attribution",
    row: "25",
    category: "Assistant or bot credit in a commit, note or pull request",
    decisions: DENY_ALL,
  },
  "gh-pr-merge": {
    id: "gh-pr-merge",
    row: "10",
    category: "Merge or approve pull request",
    decisions: ASK_CC_NOTICE_CODEX_DENY_AGY,
  },
  "gh-bypass-rules": {
    id: "gh-bypass-rules",
    row: "11",
    category: "Bypass repository merge or branch protection rules",
    decisions: DENY_ALL,
  },
  "gh-ambiguous-option": {
    id: "gh-ambiguous-option",
    row: "11b",
    category: "Gated gh command with an option value that may expand to nothing",
    decisions: DENY_ALL,
  },
  "gh-api-sensitive": {
    id: "gh-api-sensitive",
    row: "12",
    category: "Sensitive gh api write operation",
    decisions: DENY_ALL,
  },
  "gh-api-write": {
    id: "gh-api-write",
    row: "12",
    category: "Non-sensitive gh api write operation",
    decisions: ASK_CC_NOTICE_OTHERS,
  },
  "gh-workflow-run": {
    id: "gh-workflow-run",
    row: "13",
    category: "Trigger or rerun GitHub workflow",
    decisions: ASK_CC_NOTICE_CODEX_DENY_AGY,
  },
  "write-baseline": {
    id: "write-baseline",
    row: "14",
    category: "Write lint suppressions",
    decisions: DENY_ALL,
  },
  "local-destructive": {
    id: "local-destructive",
    row: "15",
    category: "Local irreversible destructive command",
    decisions: ASK_CC_DENY_OTHERS,
  },
  "shell-write-protected": {
    id: "shell-write-protected",
    row: "16",
    category: "Shell write to protected D-class or G-class file",
    decisions: DENY_ALL,
  },
  "shell-opaque-write": {
    id: "shell-opaque-write",
    row: "16",
    category: "Opaque bulk write covering repository root",
    decisions: ASK_CC_DENY_OTHERS,
  },
  "plaintext-secret": {
    id: "plaintext-secret",
    row: "26",
    category: "Plaintext credential in an edit or new file",
    decisions: DENY_ALL,
  },
  "edit-deny-file": {
    id: "edit-deny-file",
    row: "17",
    category: "Edit tool targeting D-class file",
    decisions: DENY_ALL,
  },
  "edit-gate-file": {
    id: "edit-gate-file",
    row: "18",
    category: "Edit tool targeting G-class gate file",
    decisions: ASK_CC_NOTICE_OTHERS,
  },
  "pkg-modify-deps": {
    id: "pkg-modify-deps",
    row: "19",
    category: "Package manager dependency mutation",
    decisions: ASK_CC_NOTICE_OTHERS,
  },
  "harness-regen": {
    id: "harness-regen",
    row: "20",
    category: "Regenerate harness configuration",
    decisions: ASK_CC_NOTICE_OTHERS,
  },
  "pipe-to-interpreter": {
    id: "pipe-to-interpreter",
    row: "21",
    category: "Pipe dynamic output to shell interpreter",
    decisions: DENY_ALL,
  },
  "kube-write": {
    id: "kube-write",
    row: "24",
    category: "Kubernetes write without a safe explicit context",
    decisions: DENY_ALL,
  },
  "script-depth-deny": {
    id: "script-depth-deny",
    row: "22",
    category: "Package script exceeded the analysis depth",
    decisions: DENY_ALL,
  },
  "opaque-deny": {
    id: "opaque-deny",
    row: "22",
    category: "Opaque command matched deny keyword",
    decisions: DENY_ALL,
  },
  "opaque-ask": {
    id: "opaque-ask",
    row: "22",
    category: "Opaque command matched ask keyword",
    decisions: ASK_CC_DENY_OTHERS,
  },
  "disable-harness-uninstall": {
    id: "disable-harness-uninstall",
    row: "23",
    category: "Uninstall @opendesignai/harness",
    decisions: DENY_ALL,
  },
  "disable-harness-rm-node-modules": {
    id: "disable-harness-rm-node-modules",
    row: "23",
    category: "Remove entire node_modules directory",
    decisions: ASK_CC_DENY_OTHERS,
  },
  "disable-harness-prod-install": {
    id: "disable-harness-prod-install",
    row: "23",
    category: "Install or prune without devDependencies",
    decisions: ASK_CC_DENY_OTHERS,
  },
};

export function getRuleDecision(ruleId: string, agent: AgentKind): PreToolDecision {
  const def = RULE_TABLE[ruleId];
  return def ? def.decisions[agent] : "deny";
}

export function getIntegrationBranchPatterns(config?: HookConfig): readonly string[] {
  const extra = config?.integrationBranches ?? DEFAULT_CONFIG_INTEGRATION_BRANCHES;
  return [...BUILTIN_INTEGRATION_BRANCHES, ...extra];
}

export function matchBranchPattern(branch: string, pattern: string): boolean {
  if (pattern.endsWith("/*")) {
    const prefix = pattern.slice(0, -1);
    return branch.startsWith(prefix) && branch.length > prefix.length;
  }
  return branch === pattern;
}

/**
 * The branch a push destination names. git matches a destination that does not start with `refs/`
 * against the remote's refs through `refs/%s` first, so `heads/main` updates `refs/heads/main`.
 */
function branchNameOf(ref: string): string {
  return ref.replace(/^(?:refs\/)?heads\//, "");
}

/** The tag a ref names when it is written `refs/tags/<name>` or, matched through `refs/%s`, `tags/<name>`. */
export function tagNameOf(ref: string): string | null {
  const m = /^(?:refs\/)?tags\/(.+)$/.exec(ref);
  return m ? (m[1] ?? null) : null;
}

export function isIntegrationBranch(branch: string, config?: HookConfig): boolean {
  const clean = branchNameOf(branch);
  return getIntegrationBranchPatterns(config).some((pat) => matchBranchPattern(clean, pat));
}

export function isPilotBranch(branch: string): boolean {
  const clean = branchNameOf(branch);
  return clean.startsWith("pilot/") && clean.length > "pilot/".length;
}

export function isProtectedTag(ref: string, knownTag = false): boolean {
  const tag = tagNameOf(ref);
  if (tag !== null) {
    return tag.startsWith("v") && tag.length >= 2;
  }
  if (knownTag) {
    return ref.startsWith("v") && ref.length >= 2;
  }
  return /^v\d/.test(ref);
}

/** A known tag operand can exclude release tags only with a literal non-v prefix. */
export function mayBeReleaseTag(value: string | null, literalPrefix?: string | null): boolean {
  if (value !== null) return isProtectedTag(value, true);
  const prefix = (literalPrefix ?? "").replace(/^(?:refs\/)?tags\//, "");
  return !prefix || prefix.startsWith("v");
}

function isGitKeyAllowed(key: string, allowlist: readonly string[]): boolean {
  const lower = key.toLowerCase();
  return allowlist.some((pattern) => {
    const normalized = pattern.toLowerCase();
    return normalized.endsWith(".*")
      ? lower.startsWith(normalized.slice(0, -1))
      : lower === normalized;
  });
}

export function isGitCKeyAllowed(key: string): boolean {
  return isGitKeyAllowed(key, GIT_C_ALLOWLIST);
}

export function isGitConfigWriteKeyAllowed(key: string): boolean {
  return isGitKeyAllowed(key, GIT_CONFIG_WRITE_ALLOWLIST);
}

// Match credits, not ordinary mentions of tools or human contributors.
export const ATTRIBUTION_LINES: readonly RegExp[] = [
  /^[^\p{Letter}\p{Number}\n]*(?:generated|written|created|authored|powered|assisted)[\s-]+(?:by|with|using)\b/iu,
  /^[^\p{Letter}\p{Number}]*(?:ai[- ](?:assisted|generated)|ai[- ]assistant)\s*:/iu,
];
export const ASSISTANT_IDENTITIES: RegExp =
  /(?:\b(?:claude|codex|copilot|chatgpt|openai|anthropic|gemini|cursor|devin|aider|antigravity|dependabot|renovate|bot|gpt-?\d+)\b|\[bot\]|[-_]bot\b|\b(?:github[- ]copilot|claudecode|opencode|windsurf|codeium|tabnine|amazon q)\b)/i;
