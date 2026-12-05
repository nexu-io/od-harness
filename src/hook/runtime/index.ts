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
  type HookOutcome,
  type PlatformKind,
  type RenderedHookOutput,
} from "../types.ts";
import { canonicalAlias, HookIO } from "./io.ts";
import { followedTags, pushTargets } from "./push.ts";
import { repositories, worktreePolicy } from "./repository.ts";
import {
  advisory,
  afterTool,
  beforeShell,
  checkInstalled,
  preInvocation,
  stop,
} from "./session.ts";

export { hookCommand } from "./launcher.ts";

const ALLOW: HookOutcome = { decision: "allow" };

function platformKind(platform: NodeJS.Platform): PlatformKind {
  return platform === "darwin" || platform === "win32" ? platform : "linux";
}

function registry(io: HookIO, processCwd: string): HookRegistry {
  const platform = platformKind(process.platform);

  function register(event: keyof HookRegistry): HookRegistry[keyof HookRegistry] {
    return defineHook({
      event,
      async handler(input) {
        if (event === "pre-invocation") return preInvocation(io, input);
        const { project, active, cwd, notice } = repositories(input, processCwd, io);
        const repos =
          project === active
            ? [project]
            : [active, project].map((repo) => ({
                ...repo,
                config: { ...repo.config, ...worktreePolicy(project.config, active.config) },
              }));
        const normalized = { ...input, cwd };
        if (event === "session-start") {
          const check = checkInstalled(active);
          if (!notice) return check;
          return advisory(
            check.decision === "allow-with-notice" ? `${notice}\n${check.notice}` : notice,
          );
        }
        if (event === "stop") return stop(io, normalized, project, repos, platform);
        if (event === "post-tool")
          return afterTool(io, normalized, repos, active, platform, notice);

        let warning = notice;
        let ask: HookOutcome | undefined;
        const pushCache = new Map<string, ReturnType<typeof pushTargets>>();
        const tagCache = new Map<string, ReturnType<typeof followedTags>>();
        for (const repo of repos) {
          const outcome = evaluatePreToolCall(normalized, {
            agent: normalized.agent,
            event,
            repoRoot: repo.root,
            platform,
            config: repo.config,
            resolvePath: canonicalAlias,
            resolveFollowedTags(directory, remote, sources) {
              const key = JSON.stringify([directory, remote, sources]);
              const existing = tagCache.get(key);
              if (existing !== undefined) return existing;
              const tags = followedTags(io, directory, remote, sources);
              tagCache.set(key, tags);
              return tags;
            },
            resolvePushTargets(directory, remote, implicit) {
              const key = JSON.stringify([directory, remote, implicit]);
              const existing = pushCache.get(key);
              if (existing) return existing;
              const targets = pushTargets(io, directory, remote, implicit);
              pushCache.set(key, targets);
              return targets;
            },
          });
          if (outcome.decision === "deny") return outcome;
          if (outcome.decision === "ask") ask = outcome;
          if (outcome.decision === "allow-with-notice") {
            warning = warning ? `${warning}\n${outcome.notice}` : outcome.notice;
          }
        }
        if (normalized.command !== null) await beforeShell(io, normalized, repos, platform);
        io.remaining();
        if (ask?.decision === "ask" && warning)
          return { ...ask, reason: `${ask.reason}\n${warning}` };
        return ask ?? (warning ? advisory(warning) : ALLOW);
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

function write(stream: NodeJS.WriteStream, text: string): Promise<void> {
  if (!text) return Promise.resolve();
  return new Promise((resolve) => {
    stream.once("error", resolve);
    stream.write(text, () => resolve());
  });
}

export async function runHook(agent: string, event: string): Promise<void> {
  let output: RenderedHookOutput;
  if (isAgentKind(agent) && isHookEventKind(event)) {
    const deadline = hookDeadlineMs(agent, event);
    const io = new HookIO(deadline);
    const hooks = registry(io, process.cwd());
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
  } else {
    output = renderUnknownRouteError(agent, event);
  }
  process.exitCode = output.exitCode;
  await Promise.all([write(process.stdout, output.stdout), write(process.stderr, output.stderr)]);
}
