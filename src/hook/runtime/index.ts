import {
  defineHook,
  dispatchHook,
  evaluatePreToolCall,
  hookDeadlineMs,
  MAX_STDIN_BYTES,
  type HookRegistry,
} from "../define.ts";
import { renderHookErrorOutput, renderUnknownRouteError } from "../adapters/render.ts";
import {
  isAgentKind,
  isHookEventKind,
  isPreToolEvent,
  type HookOutcome,
  type NormalizedHookInput,
  type PlatformKind,
  type RenderedHookOutput,
} from "../types.ts";
import { hookEnv, hookLogMode } from "../../cli/child-env.ts";
import { recordDecision } from "./decision-log.ts";
import { scanNewFiles } from "./new-files.ts";
import { canonicalAlias, HookIO } from "./io.ts";
import { followedTags, mappedTargets, pushReads, pushTargets } from "./push.ts";
import { readMessage } from "./message.ts";
import { worktreeWarning } from "./pending.ts";
import { repositories, worktreePolicy } from "./repository.ts";
import { checkInstalled } from "./installed.ts";
import { advisory, afterTool, beforeTool, preInvocation, stop } from "./session.ts";

export { hookCommand } from "./launcher.ts";

const ALLOW: HookOutcome = { decision: "allow" };

interface DecisionContext {
  input?: NormalizedHookInput;
  repoRoot?: string;
  result?: { outcome: HookOutcome; output: RenderedHookOutput };
}

function platformKind(platform: NodeJS.Platform): PlatformKind {
  return platform === "darwin" || platform === "win32" ? platform : "linux";
}

function registry(io: HookIO, processCwd: string, log: DecisionContext | undefined): HookRegistry {
  const platform = platformKind(process.platform);

  function register(event: keyof HookRegistry): HookRegistry[keyof HookRegistry] {
    return defineHook({
      event,
      onOutcome(outcome, output) {
        if (log) log.result = { outcome, output };
      },
      async handler(input) {
        if (event === "pre-invocation") return preInvocation(io, input);
        const { project, active, cwd, notice, failedRoot } = repositories(input, processCwd, io);
        if (log) {
          // Log the resolved directory that policy used, so edit targets hash the same everywhere.
          log.input = { ...input, cwd };
          log.repoRoot = active.root;
        }
        const repos =
          project === active
            ? [project]
            : [active, project].map((repo) => ({
                ...repo,
                config: { ...repo.config, ...worktreePolicy(project.config, active.config) },
              }));
        const normalized = { ...input, cwd };
        if (event === "session-start") {
          const message = [notice, checkInstalled(active.root)].filter(Boolean).join("\n");
          return message ? advisory(message) : ALLOW;
        }
        if (event === "stop") return stop(io, normalized, project, repos, platform);
        if (event === "post-tool") {
          if (input.toolTargetIsRemote) {
            const remote = "NOT VERIFIED: host checks cannot verify changes in a remote workspace.";
            return advisory(notice ? `${remote}\n${notice}` : remote);
          }
          const result = await afterTool(io, normalized, repos, active, platform, notice);
          // A pending snapshot can report the same failure with its path. Keep the
          // initial notice if there was no snapshot or a different root failed.
          if (
            failedRoot &&
            notice &&
            result.decision === "allow-with-notice" &&
            result.notice.startsWith(`${notice}\n`) &&
            `${result.notice}\n`.includes(`\n${worktreeWarning(failedRoot, notice)}\n`)
          ) {
            return { ...result, notice: result.notice.slice(notice.length + 1) };
          }
          return result;
        }

        let warning = notice;
        let warningRule: string | undefined;
        let ask: HookOutcome | undefined;
        const pushCache = new Map<string, ReturnType<typeof pushTargets>>();
        const tagCache = new Map<string, ReturnType<typeof followedTags>>();
        // repositories() already verified these roots, so skip the repository check for them.
        const reads = pushReads(
          io,
          repos.map((repo) => repo.root),
        );
        const { kubeConfigOverride, helmOverride, externalKubeDiff, externalKubeEditor } =
          hookEnv();
        for (const repo of repos) {
          const outcome = evaluatePreToolCall(normalized, {
            externalKubeDiff,
            externalKubeEditor,
            kubeConfigOverride,
            helmOverride,
            agent: normalized.agent,
            event,
            repoRoot: repo.root,
            platform,
            config: repo.config,
            resolvePath: canonicalAlias,
            readMessage: (directory, kind, source) => readMessage(io, directory, kind, source),
            resolveFollowedTags(directory, remote, sources) {
              const key = JSON.stringify([directory, remote === undefined, remote, sources]);
              const existing = tagCache.get(key);
              if (existing !== undefined) return existing;
              const tags = followedTags(reads, directory, remote, sources);
              tagCache.set(key, tags);
              return tags;
            },
            scanNewFiles: (directory, paths, force, literal, update, inspect) =>
              scanNewFiles(io, directory, paths, force, literal, update, inspect),
            resolvePushTargets(directory, remote, implicit) {
              const key = JSON.stringify([directory, remote, implicit]);
              const existing = pushCache.get(key);
              if (existing) return existing;
              const targets = pushTargets(reads, directory, remote, implicit);
              pushCache.set(key, targets);
              return targets;
            },
            resolveMappedTargets: (directory, remote, source) =>
              mappedTargets(reads, directory, remote, source),
          });
          if (outcome.decision === "deny") return outcome;
          if (outcome.decision === "ask") ask = outcome;
          if (outcome.decision === "allow-with-notice") {
            warningRule ??= outcome.ruleId;
            warning = warning ? `${warning}\n${outcome.notice}` : outcome.notice;
          }
        }
        if (
          !input.toolTargetIsRemote &&
          (normalized.command !== null || normalized.editTargets.length)
        )
          await beforeTool(io, normalized, repos, platform);
        io.remaining();
        if (ask?.decision === "ask" && warning)
          return { ...ask, reason: `${ask.reason}\n${warning}` };
        if (ask) return ask;
        if (!warning) return ALLOW;
        return {
          decision: "allow-with-notice",
          notice: warning,
          ruleId: warningRule ?? "hook-runtime",
        };
      },
    });
  }
  return {
    "pre-bash": register("pre-bash"),
    "pre-edit": register("pre-edit"),
    "post-tool": register("post-tool"),
    stop: register("stop"),
    "session-start": register("session-start"),
    "pre-invocation": register("pre-invocation"),
  };
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_STDIN_BYTES)
      throw new Error(`stdin exceeded maximum size of ${MAX_STDIN_BYTES} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function write(stream: NodeJS.WriteStream, text: string): Promise<boolean> {
  if (!text) return Promise.resolve(true);
  return new Promise((resolve) => {
    const failed = () => resolve(false);
    stream.once("error", failed);
    try {
      stream.write(text, (error) => {
        // Node may emit error after reporting it to the callback. Keep the
        // listener on failure so the late event cannot change the exit code.
        if (error) return failed();
        stream.removeListener("error", failed);
        resolve(true);
      });
    } catch {
      failed();
    }
  });
}

export async function runHook(agent: string, event: string): Promise<void> {
  let output: RenderedHookOutput;
  if (isAgentKind(agent) && isHookEventKind(event)) {
    const deadline = hookDeadlineMs(agent, event);
    // Let a timed-out Stop command report its gate failure before the outer hook deadline.
    const io = new HookIO(event === "stop" ? deadline - 1000 : deadline);
    const mode = hookLogMode();
    const log: DecisionContext | undefined =
      mode !== "0" && (event === "pre-bash" || event === "pre-edit") ? {} : undefined;
    const hooks = registry(io, process.cwd(), log);
    let timer: NodeJS.Timeout | undefined;
    let fault: (() => void) | undefined;
    const failure = new Promise<RenderedHookOutput>((resolve) => {
      fault = () => resolve(hooks[event].prebuiltFallback[agent]);
      process.once("uncaughtException", fault);
      process.once("unhandledRejection", fault);
      timer = setTimeout(() => {
        resolve(renderHookErrorOutput(agent, event, "hook exceeded its internal deadline"));
      }, deadline);
    });
    const dispatch = async (): Promise<RenderedHookOutput> => {
      try {
        const rawStdin = await readStdin();
        io.remaining();
        return (await dispatchHook(hooks, { agent, event, rawStdin, repoRoot: "" })).output;
      } catch (error) {
        const detail = error instanceof Error ? error.message : "unexpected internal failure";
        return renderHookErrorOutput(agent, event, detail);
      }
    };
    try {
      output = await Promise.race([failure, dispatch()]);
    } finally {
      clearTimeout(timer);
      if (fault) {
        process.removeListener("uncaughtException", fault);
        process.removeListener("unhandledRejection", fault);
      }
      if (!process.stdin.readableEnded) process.stdin.destroy();
    }
    if (log && (event === "pre-bash" || event === "pre-edit")) {
      const outcome = log.result?.output === output ? log.result.outcome : undefined;
      // Codex routes apply_patch through pre-bash; the record names the kind of call, as policy does.
      const input = log.input;
      const kind =
        input === undefined
          ? event
          : input.command !== null
            ? "pre-bash"
            : input.editTargets.length > 0
              ? "pre-edit"
              : event;
      recordDecision(agent, kind, input, log.repoRoot, outcome, mode === "full");
    }
  } else {
    output = renderUnknownRouteError(agent, event);
  }
  process.exitCode = output.exitCode;
  const written = await write(process.stdout, output.stdout);
  if (!written && (!isHookEventKind(event) || isPreToolEvent(event))) {
    process.exitCode = 2;
    await write(
      process.stderr,
      "od-harness could not write the PreToolUse decision. Tool call blocked.\n",
    );
    return;
  }
  await write(process.stderr, output.stderr);
}
