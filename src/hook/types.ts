// Pure stateless types for the od-harness hook core (A4-1a).

export type AgentKind = "cc" | "codex" | "agy";

export type HookEventKind =
  | "pre-bash"
  | "pre-edit"
  | "post-tool"
  | "stop"
  | "session-start"
  | "pre-invocation";

export type PlatformKind = "darwin" | "win32" | "linux";

export type PreToolDecision = "allow" | "deny" | "ask" | "allow-with-notice";

export type HookOutcome =
  | { readonly decision: "allow"; readonly logNotice?: string }
  | { readonly decision: "deny"; readonly reason: string; readonly ruleId: string }
  | { readonly decision: "ask"; readonly reason: string; readonly ruleId: string }
  | { readonly decision: "allow-with-notice"; readonly notice: string; readonly ruleId: string }
  | { readonly decision: "block"; readonly reason: string; readonly ruleId?: string }
  | { readonly decision: "overwrite-result"; readonly overwriteResult: string };

export interface PushTargetInfo {
  readonly remote?: string;
  readonly dstBranch: string;
  readonly isTag?: boolean;
  readonly isForce?: boolean;
  readonly isDelete?: boolean;
}

export interface HookConfig {
  readonly mode?: "enforce" | "advisory";
  /** Deny when the nesting limit cuts off analysis inside a resolved package script. Defaults to true. Setting false is deprecated. */
  readonly denyDeepPackageScripts?: boolean;
  readonly kubeWriteContexts?: readonly string[];
  /**
   * Additional integration branches where any push is denied.
   * Built-in integration branches (`main`, `master`, `release/*`, `cloud/main`) are always enforced.
   * Defaults to `["pilot/mfe"]` when omitted.
   */
  readonly integrationBranches?: readonly string[];
  /** Extra repository-specific gate files (G-class) as repo-relative paths or globs. */
  readonly gateFiles?: readonly string[];
  readonly attributionMarkers?: readonly string[];
  /** Extra repository-specific deny files (D-class) as repo-relative paths or globs. */
  readonly denyFiles?: readonly string[];
  readonly secretIgnorePaths?: readonly string[];
}

export interface HookEvalContext {
  /** Codex reports the host cwd even when the tool runs remotely. */
  readonly toolTargetIsRemote?: boolean;
  readonly externalKubeDiff?: boolean;
  readonly externalKubeEditor?: boolean;
  readonly kubeConfigOverride?: boolean;
  readonly helmOverride?: boolean;
  readonly agent: AgentKind;
  /** Realpath-resolved repository root. */
  readonly repoRoot: string;
  /** Realpath-resolved working directory where the command or edit runs (`stdin.cwd`). */
  readonly cwd: string;
  /** Target OS platform for case-sensitivity (`darwin` and `win32` are case-insensitive). */
  readonly platform?: PlatformKind;
  readonly config?: HookConfig;
  readonly readMessage?: (
    cwd: string,
    kind: "file" | "commit" | "blob",
    source: string,
  ) => string | null;
  /**
   * Optional pre-resolved push targets supplied by the stateful runtime (A4-1b) for bare `git push`.
   * In the stateless core (A4-1a) this is omitted, so bare pushes are treated as unresolved.
   */
  readonly resolvedPushTargets?: readonly PushTargetInfo[];
  readonly scanNewFiles?: (
    cwd: string,
    paths: readonly string[],
    force: boolean,
    literal: boolean,
    update: boolean,
    inspect: (file: string, content: string) => boolean,
  ) => boolean;
  readonly resolvePath?: (target: string, cwd: string) => string;
  readonly resolveFollowedTags?: (
    cwd: string,
    /** null selects Git's default, undefined means the remote is dynamic. */
    remote: string | null | undefined,
    sources: readonly (string | null)[] | null,
  ) => readonly PushTargetInfo[] | null;
  readonly resolvePushTargets?: (
    cwd: string,
    remote: string | null,
    implicit: boolean,
  ) => readonly PushTargetInfo[];
  /**
   * Where Git sends an explicit refspec without a colon (`git push origin topic`) through
   * remote.<name>.push or push.default=upstream: a full refs/heads/ or refs/tags/ destination,
   * null when Git pushes it to its own name, undefined when the mapping cannot be verified.
   */
  readonly resolveMappedTarget?: (
    cwd: string,
    /** null selects Git's default, undefined means the remote is dynamic. */
    remote: string | null | undefined,
    refspec: string,
  ) => { readonly ref: string; readonly force: boolean } | null | undefined;
}

type ProtectedClass = "D" | "G" | "none";

export interface PathClassification {
  readonly kind: ProtectedClass;
  readonly pattern: string | null;
  readonly reason: string | null;
}

export interface ResolvedTargetPath {
  readonly normalized: string;
  readonly relPath: string | null;
  readonly outsideRepo: boolean;
  readonly basename: string;
}

export interface RuleVerdict {
  readonly ruleId: string;
  readonly row: string;
  readonly decision: PreToolDecision;
  readonly reason: string;
  readonly opaqueFallback?: boolean;
  readonly logNotice?: string;
}

export interface EditTarget {
  /** Only inserted text. The managed-block hint also contains deletions and context. */
  readonly inserted?: string;
  readonly path: string;
  /** Optional raw content or patch snippet used to detect managed-block edits on `AGENTS.md`. */
  readonly contentHint?: string;
  /** True when the tool overwrites the entire file rather than performing a targeted edit/append. */
  readonly fullOverwrite?: boolean;
  /** Explicit override when the caller already knows whether the managed block was touched. */
  readonly touchesManagedBlock?: boolean;
}

export interface NormalizedHookInput {
  /** Codex reports the host cwd even when the tool runs remotely. */
  readonly toolTargetIsRemote?: boolean;
  readonly agent: AgentKind;
  readonly event: HookEventKind;
  readonly rawEventName: string;
  readonly sessionId: string | null;
  readonly cwd: string;
  readonly toolName: string | null;
  readonly toolUseId: string | null;
  readonly command: string | null;
  readonly editTargets: readonly EditTarget[];
  readonly toolResult: string | null;
  readonly toolError: string | null;
  readonly stopHookActive: boolean;
  readonly stopRound?: string | null;
  readonly terminationReason: string | null;
  readonly fullyIdle: boolean | null;
  readonly executionNum: number | null;
  readonly invocationNum: number | null;
  readonly permissionMode: string | null;
  readonly workspacePaths: readonly string[];
}

export interface RenderedHookOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export const ALL_AGENTS: readonly AgentKind[] = ["cc", "codex", "agy"];

export const ALL_HOOK_EVENTS: readonly HookEventKind[] = [
  "pre-bash",
  "pre-edit",
  "post-tool",
  "stop",
  "session-start",
  "pre-invocation",
];

export function isAgentKind(value: string): value is AgentKind {
  return value === "cc" || value === "codex" || value === "agy";
}

export function isHookEventKind(value: string): value is HookEventKind {
  return (
    value === "pre-bash" ||
    value === "pre-edit" ||
    value === "post-tool" ||
    value === "stop" ||
    value === "session-start" ||
    value === "pre-invocation"
  );
}

export function isPreToolEvent(event: HookEventKind): boolean {
  return event === "pre-bash" || event === "pre-edit";
}
