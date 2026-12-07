import { D_CLASS_PATTERNS } from "../hook/paths.ts";
import { hookCommand } from "../hook/runtime/launcher.ts";
import type { AgentKind, HookEventKind } from "../hook/types.ts";
import { parseProjectJson, record } from "./agent-project.ts";
import { claudeSandbox } from "./agent-sandbox.ts";
import { UsageError } from "./git.ts";

const STATUS_PREFIX = "od-harness: ";
const [, CLAUDE_LAUNCHER] = hookCommand("cc", "pre-bash").args;

const CC_DENY = [
  ...D_CLASS_PATTERNS.map((pattern) => `Edit(/${pattern})`),
  "Bash(npm publish *)",
  "Bash(pnpm publish *)",
  "Bash(yarn publish *)",
  "Bash(npm dist-tag *)",
  "Bash(npm unpublish *)",
  "Bash(npm deprecate *)",
  "Bash(gh pr merge --admin *)",
  "Bash(gh pr merge * --admin)",
  "Bash(gh pr merge * --admin *)",
];

// Claude Code turns `Edit(...)` deny rules into sandbox write denials for shell commands too. With
// the sandbox on, a `.git` rule would stop Git itself from writing its index and objects, so the
// sandbox preset leaves `.git` to the pre-edit and pre-bash hooks (docs/sandbox.md).
const CC_GIT_DENY = CC_DENY.filter((rule) => /^Edit\(\/\.git(?:\/|\))/.test(rule));

type HookCommand = ReturnType<typeof hookCommand> & { statusMessage?: string };

interface HookGroup {
  matcher?: string;
  hooks: HookCommand[];
}

function group(agent: AgentKind, event: HookEventKind, matcher?: string): HookGroup {
  const { onFailure, ...command } = { onFailure: undefined, ...hookCommand(agent, event) };
  const hook = {
    ...command,
    ...(agent === "agy" ? {} : { statusMessage: `${STATUS_PREFIX}${event}` }),
    ...(onFailure === undefined ? {} : { onFailure }),
  };
  return { ...(matcher === undefined ? {} : { matcher }), hooks: [hook] };
}

const CC_TOOLS = "Edit|Write|NotebookEdit";
const CC_HOOKS = {
  SessionStart: [group("cc", "session-start")],
  PreToolUse: [group("cc", "pre-bash", "Bash"), group("cc", "pre-edit", CC_TOOLS)],
  PostToolUse: [group("cc", "post-tool", `Bash|${CC_TOOLS}`)],
  Stop: [group("cc", "stop")],
};

export const CODEX_SETTINGS: { hooks: Record<string, HookGroup[]> } = {
  hooks: {
    SessionStart: [group("codex", "session-start")],
    PreToolUse: [group("codex", "pre-bash", "^(Bash|apply_patch)$")],
    PostToolUse: [group("codex", "post-tool", "^(Bash|apply_patch)$")],
    Stop: [group("codex", "stop")],
  },
};

export const AGY_SETTINGS: Record<string, Record<string, HookGroup[] | HookCommand[]>> = {
  "od-harness": {
    SessionStart: group("agy", "session-start").hooks,
    PreToolUse: [
      group("agy", "pre-bash", "^run_command$"),
      group("agy", "pre-edit", "^(write_file|edit_file)$"),
    ],
    PostToolUse: [group("agy", "post-tool", "^(run_command|write_file|edit_file)$")],
    PreInvocation: group("agy", "pre-invocation").hooks,
    Stop: group("agy", "stop").hooks,
  },
};

function ownedClaudeHook(value: unknown): boolean {
  const hook = record(value);
  const status = hook?.["statusMessage"];
  const args = hook?.["args"];
  return (
    (typeof status === "string" && status.startsWith(STATUS_PREFIX)) ||
    (Array.isArray(args) && args[0] === "-e" && args[1] === CLAUDE_LAUNCHER && args[2] === "cc")
  );
}

function userHookGroups(value: unknown, field: string): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new UsageError(`${field} must be an array`);
  return value.flatMap((entry: unknown) => {
    const item = record(entry);
    const hooks = item?.["hooks"];
    if (!Array.isArray(hooks) || !hooks.some(ownedClaudeHook)) return [entry];
    const userHooks = hooks.filter((hook: unknown) => !ownedClaudeHook(hook));
    return userHooks.length > 0 ? [{ ...item, hooks: userHooks }] : [];
  });
}

/**
 * Merge od-harness hooks and deny rules into `.claude/settings.json`. `sandboxPaths` turns on the
 * OS sandbox preset with those `denyWrite` paths (docs/sandbox.md).
 */
export function claudeSettings(
  content: string | undefined,
  file: string,
  sandboxPaths?: readonly string[],
): Record<string, unknown> {
  const sandbox = sandboxPaths !== undefined;
  const existing = content === undefined ? {} : parseProjectJson(content, file);
  const hooks = record(existing["hooks"] ?? {});
  const permissions = record(existing["permissions"] ?? {});
  if (!hooks || !permissions) throw new UsageError(`${file} hooks and permissions must be objects`);
  const deny = permissions["deny"] ?? [];
  if (!Array.isArray(deny) || deny.some((entry: unknown) => typeof entry !== "string")) {
    throw new UsageError(`${file} permissions.deny must be an array of strings`);
  }
  if (sandbox && existing["disableAllHooks"] === true) {
    // Without hooks nothing would guard `.git` once its edit rules are gone.
    throw new UsageError(
      `Remove disableAllHooks from ${file} before turning on hooks.sandbox: the sandbox leaves .git to the hooks.`,
    );
  }
  const sandboxSettings = claudeSandbox(existing["sandbox"], sandbox, file, sandboxPaths ?? []);
  const managed = sandbox ? CC_DENY.filter((rule) => !CC_GIT_DENY.includes(rule)) : CC_DENY;
  const userDeny = sandbox ? deny.filter((rule: string) => !CC_GIT_DENY.includes(rule)) : deny;
  const { sandbox: _previous, ...rest } = existing;
  return {
    ...rest,
    ...(sandboxSettings === undefined ? {} : { sandbox: sandboxSettings }),
    hooks: {
      ...hooks,
      ...Object.fromEntries(
        Object.entries(CC_HOOKS).map(([event, entries]) => [
          event,
          [...userHookGroups(hooks[event], `${file} hooks.${event}`), ...entries],
        ]),
      ),
    },
    permissions: {
      ...permissions,
      deny: [...userDeny, ...managed.filter((rule) => !userDeny.includes(rule))],
    },
  };
}
