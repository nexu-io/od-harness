// `defineHook` registration wrapper and fail-closed / fail-open runner (Plan 1.2 & 2.4.3).
// Pure / injectable design: no direct filesystem, git, subprocess, or wall-clock calls.
import { HookPayloadError, normalizeHookPayload } from "./adapters/normalize.ts";
import {
  renderHookErrorOutput,
  renderHookOutput,
  renderUnknownRouteError,
} from "./adapters/render.ts";
import { evaluateEditTool, evaluateShellCommand } from "./rules/evaluate.ts";
import {
  isAgentKind,
  isHookEventKind,
  type AgentKind,
  type HookConfig,
  type HookEvalContext,
  type HookEventKind,
  type HookOutcome,
  type NormalizedHookInput,
  type PlatformKind,
  type PushTargetInfo,
  type RenderedHookOutput,
  type RuleVerdict,
} from "./types.ts";

/** Maximum accepted stdin byte length (1 MiB, Plan 2.4.3). */
export const MAX_STDIN_BYTES: number = 1024 * 1024;

/** Internal deadlines shorter than the agent-configured hook timeouts (Plan 2.4.3). */
export const DEFAULT_DEADLINE_MS: Readonly<Record<AgentKind, number>> = {
  cc: 4_000,
  codex: 8_000,
  agy: 8_000,
};

interface HookRuntimeContext {
  readonly agent: AgentKind;
  readonly event: HookEventKind;
  readonly repoRoot: string;
  readonly platform?: PlatformKind;
  readonly config?: HookConfig;
  readonly resolvedPushTargets?: readonly PushTargetInfo[];
  readonly loadConfig?: () => HookConfig | Promise<HookConfig>;
}

type HookHandlerFn = (
  input: NormalizedHookInput,
  ctx: HookRuntimeContext,
) => HookOutcome | Promise<HookOutcome>;

export interface HookHandlerSpec {
  readonly event: HookEventKind;
  readonly handler: HookHandlerFn;
}

export interface DefinedHook {
  readonly event: HookEventKind;
  readonly prebuiltFallback: Readonly<Record<AgentKind, RenderedHookOutput>>;
  readonly execute: (request: HookExecuteRequest) => Promise<HookDispatchResult>;
}

interface HookWriteTarget {
  readonly writeStdout: (text: string) => void;
  readonly writeStderr: (text: string) => void;
}

type TimeoutScheduler = (ms: number, onTimeout: () => void) => () => void;

interface HookExecuteRequest {
  readonly agent: AgentKind;
  readonly rawStdin: string;
  readonly repoRoot: string;
  readonly platform?: PlatformKind;
  readonly config?: HookConfig;
  readonly resolvedPushTargets?: readonly PushTargetInfo[];
  readonly loadConfig?: () => HookConfig | Promise<HookConfig>;
  readonly deadlineMs?: number;
  readonly scheduleTimeout?: TimeoutScheduler;
  readonly io?: HookWriteTarget;
}

export interface HookDispatchRequest {
  readonly agent: string;
  readonly event: string;
  readonly rawStdin: string;
  readonly repoRoot: string;
  readonly platform?: PlatformKind;
  readonly config?: HookConfig;
  readonly resolvedPushTargets?: readonly PushTargetInfo[];
  readonly loadConfig?: () => HookConfig | Promise<HookConfig>;
  readonly deadlineMs?: number;
  readonly scheduleTimeout?: TimeoutScheduler;
  readonly io?: HookWriteTarget;
}

export interface HookDispatchResult {
  readonly output: RenderedHookOutput;
  readonly emitted: boolean;
  readonly writeFailed: boolean;
  readonly writeError: string | null;
}

export type HookRegistry = Readonly<Record<HookEventKind, DefinedHook>>;

const TEXT_ENCODER = new TextEncoder();

function utf8ByteLength(text: string): number {
  return TEXT_ENCODER.encode(text).byteLength;
}

function formatErrorDetail(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  return String(err);
}

function parseRawStdinJson(rawStdin: string): unknown {
  if (utf8ByteLength(rawStdin) > MAX_STDIN_BYTES) {
    throw new HookPayloadError(
      "OVERSIZE_STDIN",
      `stdin exceeded maximum size of ${MAX_STDIN_BYTES} bytes.`,
    );
  }
  const normalized = rawStdin.replaceAll("\r\n", "\n").trim();
  if (normalized.length === 0) {
    throw new HookPayloadError("EMPTY_STDIN", "stdin was empty.");
  }
  try {
    return JSON.parse(normalized) as unknown;
  } catch (err) {
    throw new HookPayloadError("INVALID_JSON", `invalid JSON on stdin: ${formatErrorDetail(err)}`);
  }
}

function verdictToOutcome(verdict: RuleVerdict): HookOutcome {
  switch (verdict.decision) {
    case "allow":
      return verdict.logNotice
        ? { decision: "allow", logNotice: verdict.logNotice }
        : { decision: "allow" };
    case "deny":
      return { decision: "deny", reason: verdict.reason, ruleId: verdict.ruleId };
    case "ask":
      return { decision: "ask", reason: verdict.reason, ruleId: verdict.ruleId };
    case "allow-with-notice":
      return { decision: "allow-with-notice", notice: verdict.reason, ruleId: verdict.ruleId };
  }
}

function emitOutputOnce(output: RenderedHookOutput, io?: HookWriteTarget): HookDispatchResult {
  if (!io) {
    return { output, emitted: true, writeFailed: false, writeError: null };
  }
  let writeFailed = false;
  let writeError: string | null = null;
  if (output.stdout.length > 0) {
    try {
      io.writeStdout(output.stdout);
    } catch (err) {
      writeFailed = true;
      writeError = formatErrorDetail(err);
    }
  }
  if (output.stderr.length > 0) {
    try {
      io.writeStderr(output.stderr);
    } catch (err) {
      writeFailed = true;
      writeError = writeError ?? formatErrorDetail(err);
    }
  }
  return { output, emitted: true, writeFailed, writeError };
}

/**
 * Wrap a hook event handler with single-emission guarantees, stdin size/JSON validation,
 * injectable deadline enforcement, and pre-built fail-closed (PreToolUse) or fail-open-with-notice
 * (Stop/PostToolUse/SessionStart/PreInvocation) error responses (Plan 2.4.3).
 */
export function defineHook(spec: HookHandlerSpec): DefinedHook {
  // Pre-build fallback failure outputs at registration time so error emission has minimal dependencies.
  const prebuiltFallback: Record<AgentKind, RenderedHookOutput> = {
    cc: renderHookErrorOutput("cc", spec.event, "unexpected internal failure"),
    codex: renderHookErrorOutput("codex", spec.event, "unexpected internal failure"),
    agy: renderHookErrorOutput("agy", spec.event, "unexpected internal failure"),
  };

  async function execute(request: HookExecuteRequest): Promise<HookDispatchResult> {
    const agent = request.agent;
    const deadlineMs = request.deadlineMs ?? DEFAULT_DEADLINE_MS[agent];
    let settled = false;
    let cancelTimer: (() => void) | null = null;

    return await new Promise<HookDispatchResult>((resolve) => {
      const emit = (output: RenderedHookOutput): void => {
        if (settled) return;
        settled = true;
        if (cancelTimer) {
          cancelTimer();
          cancelTimer = null;
        }
        resolve(emitOutputOnce(output, request.io));
      };

      const fail = (detail: string): void => {
        try {
          emit(renderHookErrorOutput(agent, spec.event, detail));
        } catch (renderErr) {
          // Last-resort fallback to the pre-built output when dynamic rendering itself throws.
          const fallback = prebuiltFallback[agent];
          emit({
            stdout: fallback.stdout,
            stderr: fallback.stderr || `${formatErrorDetail(renderErr)}\n`,
            exitCode: fallback.exitCode,
          });
        }
      };

      if (request.scheduleTimeout) {
        cancelTimer = request.scheduleTimeout(deadlineMs, () => {
          fail(`hook exceeded internal deadline (${deadlineMs}ms)`);
        });
      }

      const run = async (): Promise<void> => {
        const parsed = parseRawStdinJson(request.rawStdin);
        const normalized = normalizeHookPayload(agent, spec.event, parsed);
        const loadedConfig = request.loadConfig ? await request.loadConfig() : request.config;
        const runtimeCtx: HookRuntimeContext = {
          agent,
          event: spec.event,
          repoRoot: request.repoRoot,
          ...(request.platform ? { platform: request.platform } : {}),
          ...(loadedConfig ? { config: loadedConfig } : {}),
          ...(request.resolvedPushTargets
            ? { resolvedPushTargets: request.resolvedPushTargets }
            : {}),
        };
        const outcome = await spec.handler(normalized, runtimeCtx);
        emit(renderHookOutput(agent, spec.event, outcome));
      };

      void run().catch((err: unknown) => {
        fail(formatErrorDetail(err));
      });
    });
  }

  return {
    event: spec.event,
    prebuiltFallback,
    execute,
  };
}

/**
 * PreToolUse policy for one tool call, chosen by the tool rather than by the event it was routed to:
 * a shell tool (`Bash`, `run_command`) is evaluated as a command and an edit tool (`Write`,
 * `MultiEdit`, `apply_patch`, `write_file`, ...) by its targets, whether the agent's configuration
 * sent it to `pre-bash` or `pre-edit`. Other tools are allowed (explicitly on Antigravity).
 */
function evaluatePreToolCall(input: NormalizedHookInput, ctx: HookRuntimeContext): HookOutcome {
  const evalCtx: HookEvalContext = {
    agent: ctx.agent,
    repoRoot: ctx.repoRoot,
    cwd: input.cwd,
    ...(ctx.platform ? { platform: ctx.platform } : {}),
    ...(ctx.config ? { config: ctx.config } : {}),
    ...(ctx.resolvedPushTargets ? { resolvedPushTargets: ctx.resolvedPushTargets } : {}),
  };
  if (input.command !== null) {
    return verdictToOutcome(evaluateShellCommand(input.command, evalCtx).verdict);
  }
  if (input.editTargets.length > 0) {
    return verdictToOutcome(evaluateEditTool(input.editTargets, evalCtx));
  }
  return { decision: "allow" };
}

/** Create the default stateless A4-1a hook registry with all handlers wrapped by `defineHook`. */
export function createCoreHookRegistry(): HookRegistry {
  const preBash = defineHook({ event: "pre-bash", handler: evaluatePreToolCall });
  const preEdit = defineHook({ event: "pre-edit", handler: evaluatePreToolCall });

  const postTool = defineHook({
    event: "post-tool",
    handler() {
      return { decision: "allow" };
    },
  });

  const stop = defineHook({
    event: "stop",
    handler() {
      return { decision: "allow" };
    },
  });

  const sessionStart = defineHook({
    event: "session-start",
    handler() {
      return { decision: "allow" };
    },
  });

  const preInvocation = defineHook({
    event: "pre-invocation",
    handler() {
      return { decision: "allow" };
    },
  });

  return {
    "pre-bash": preBash,
    "pre-edit": preEdit,
    "post-tool": postTool,
    stop,
    "session-start": sessionStart,
    "pre-invocation": preInvocation,
  };
}

/**
 * Route an incoming `<agent> <event>` invocation through the hook registry.
 * Unknown agent or event routes fail closed without throwing.
 */
export async function dispatchHook(
  registry: HookRegistry,
  request: HookDispatchRequest,
): Promise<HookDispatchResult> {
  if (!isAgentKind(request.agent) || !isHookEventKind(request.event)) {
    const out = renderUnknownRouteError(request.agent, request.event);
    return emitOutputOnce(out, request.io);
  }
  const hook = registry[request.event];
  return await hook.execute({
    agent: request.agent,
    rawStdin: request.rawStdin,
    repoRoot: request.repoRoot,
    ...(request.platform ? { platform: request.platform } : {}),
    ...(request.config ? { config: request.config } : {}),
    ...(request.resolvedPushTargets ? { resolvedPushTargets: request.resolvedPushTargets } : {}),
    ...(request.loadConfig ? { loadConfig: request.loadConfig } : {}),
    ...(request.deadlineMs !== undefined ? { deadlineMs: request.deadlineMs } : {}),
    ...(request.scheduleTimeout ? { scheduleTimeout: request.scheduleTimeout } : {}),
    ...(request.io ? { io: request.io } : {}),
  });
}
