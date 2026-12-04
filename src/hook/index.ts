// Public pure stateless hook core API (A4-1a).
export { HookPayloadError, normalizeHookPayload } from "./adapters/normalize.ts";
export {
  renderHookErrorOutput,
  renderHookOutput,
  renderUnknownRouteError,
} from "./adapters/render.ts";
export {
  DEFAULT_DEADLINE_MS,
  MAX_STDIN_BYTES,
  createCoreHookRegistry,
  defineHook,
  dispatchHook,
  type HookRegistry,
} from "./define.ts";
export {
  D_CLASS_PATTERNS,
  G_CLASS_PATTERNS,
  MANAGED_BLOCK_BEGIN_MARKER,
  MANAGED_BLOCK_END_MARKER,
  PROTECTED_LITERAL_FRAGMENTS,
  classifyProtectedPath,
  detectsManagedBlockTouch,
  findProtectedLiteralMention,
  isAbsolutePath,
  isCaseInsensitivePlatform,
  joinPaths,
  matchGlob,
  normalizePath,
  pathBasename,
  resolveRepoRelative,
} from "./paths.ts";
export {
  ASK_KEYWORDS,
  BUILTIN_INTEGRATION_BRANCHES,
  DEFAULT_CONFIG_INTEGRATION_BRANCHES,
  DENY_KEYWORDS,
  GIT_C_ALLOWLIST,
  GIT_CONFIG_ENV_EXACT,
  GIT_REDIRECT_ENV_VARS,
  RULE_TABLE,
  SENSITIVE_GRAPHQL_MUTATIONS,
  SENSITIVE_REST_ENDPOINTS,
  getIntegrationBranchPatterns,
  getRuleDecision,
  isGitCKeyAllowed,
  isGitConfigEnvVar,
  isIntegrationBranch,
  isPilotBranch,
  isProtectedTag,
  matchBranchPattern,
} from "./rules/data.ts";
export {
  evaluateEditTool,
  evaluateShellCommand,
  extractApplyPatchTargets,
  selectHighestVerdict,
} from "./rules/evaluate.ts";
export { analyzeShellCommand } from "./shell/expand.ts";
export { lexShell } from "./shell/lexer.ts";
export { parseShell } from "./shell/parser.ts";
export { MAX_SHELL_DEPTH } from "./shell/types.ts";
export {
  ALL_AGENTS,
  ALL_HOOK_EVENTS,
  isAgentKind,
  isHookEventKind,
  isPreToolEvent,
  type AgentKind,
  type EditTarget,
  type HookConfig,
  type HookEventKind,
  type PlatformKind,
  type PreToolDecision,
  type PushTargetInfo,
  type RenderedHookOutput,
} from "./types.ts";
