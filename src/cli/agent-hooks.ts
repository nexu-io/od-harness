import { D_CLASS_PATTERNS } from "../hook/paths.ts";
import type { AgentKind, HookEventKind } from "../hook/types.ts";
import { parseProjectJson, record } from "./agent-project.ts";
import { UsageError } from "./git.ts";

// Use the A4-1b command template (3c700da) until this branch can import hookCommand after rebasing.
const HOOK_LAUNCHER = [
  "const fs=require('node:fs'),p=require('node:path'),m=require('node:module'),u=require('node:url')",
  "const [a,e]=process.argv.slice(1),pre=e==='pre-bash'||e==='pre-edit'",
  "const route=['cc','codex','agy'].includes(a)&&(pre||['post-tool','stop','session-start','pre-invocation'].includes(e))",
  "const pkg='@opendesignai/harness',notice='od-harness is not installed. Hooks are inactive. Run npm ci or pnpm install --frozen-lockfile.'",
  "const output=o=>{process.stdout.once('error',()=>{});process.stdout.write(JSON.stringify(o)+'\\n')}",
  "function missing(){if(a!=='agy')return output({systemMessage:notice});if(pre)return output({decision:'allow',reason:notice});if(e==='session-start'||e==='pre-invocation')return output({injectSteps:[{systemMessage:{systemMessage:notice}}]});process.stderr.write(notice+'\\n')}",
  "function fail(err){process.stderr.write('od-harness hook could not load ('+(err.code||err.name||'error')+'). Run npm ci or pnpm install --frozen-lockfile.\\n');process.exitCode=pre||!route?2:0}",
  "async function run(){if(!route)throw new Error('Unknown hook route');const base=a==='cc'?process.env.CLAUDE_PROJECT_DIR:process.cwd();if(!base||!p.isAbsolute(base)||!fs.statSync(base).isDirectory())throw new Error('Missing hook project directory');const r=m.createRequire(p.join(base,'package.json'));let f;try{f=r.resolve(pkg+'/hook')}catch(err){if(err.code!=='MODULE_NOT_FOUND')throw err;for(const dir of r.resolve.paths(pkg)||[]){try{fs.lstatSync(p.join(dir,pkg))}catch(stat){if(stat.code==='ENOENT'||stat.code==='ENOTDIR')continue;throw stat}throw err}return missing()}const hook=await import(u.pathToFileURL(f).href);await hook.runHook(a,e)}",
  "run().catch(fail)",
].join(";");
const STATUS_PREFIX = "od-harness: ";

const CC_DENY = [
  ...D_CLASS_PATTERNS.map((pattern) => `Edit(/${pattern})`),
  "Bash(npm publish *)",
  "Bash(pnpm publish *)",
  "Bash(yarn publish *)",
  "Bash(npm dist-tag *)",
  "Bash(npm unpublish *)",
  "Bash(npm deprecate *)",
  "Bash(gh pr merge * --admin *)",
];

interface HookCommand {
  type: "command";
  command: string;
  args?: string[];
  timeout: number;
  statusMessage?: string;
  onFailure?: "block";
}

interface HookGroup {
  matcher?: string;
  hooks: HookCommand[];
}

function group(
  agent: AgentKind,
  event: HookEventKind,
  timeout: number,
  matcher?: string,
): HookGroup {
  const type = "command";
  const statusMessage = `${STATUS_PREFIX}${event}`;
  const hook: HookCommand =
    agent === "cc"
      ? {
          type,
          command: "node",
          args: ["-e", HOOK_LAUNCHER, agent, event],
          timeout,
          statusMessage,
          ...(event === "pre-bash" || event === "pre-edit" ? { onFailure: "block" } : {}),
        }
      : {
          type,
          command: `node -e "${HOOK_LAUNCHER}" ${agent} ${event}`,
          timeout,
          ...(agent === "codex" ? { statusMessage } : {}),
        };
  return { ...(matcher === undefined ? {} : { matcher }), hooks: [hook] };
}

const CC_TOOLS = "Edit|Write|NotebookEdit";
const CC_HOOKS = {
  SessionStart: [group("cc", "session-start", 5)],
  PreToolUse: [group("cc", "pre-bash", 5, "Bash"), group("cc", "pre-edit", 5, CC_TOOLS)],
  PostToolUse: [group("cc", "post-tool", 5, `Bash|${CC_TOOLS}`)],
  Stop: [group("cc", "stop", 180)],
};

export const CODEX_SETTINGS: { hooks: Record<string, HookGroup[]> } = {
  hooks: {
    SessionStart: [group("codex", "session-start", 10)],
    PreToolUse: [group("codex", "pre-bash", 10, "^(Bash|apply_patch)$")],
    PostToolUse: [group("codex", "post-tool", 10, "^(Bash|apply_patch)$")],
    Stop: [group("codex", "stop", 180)],
  },
};

export const AGY_SETTINGS: Record<string, Record<string, HookGroup[] | HookCommand[]>> = {
  "od-harness": {
    SessionStart: group("agy", "session-start", 10).hooks,
    PreToolUse: [
      group("agy", "pre-bash", 10, "^run_command$"),
      group("agy", "pre-edit", 10, "^(write_file|edit_file)$"),
    ],
    PostToolUse: [group("agy", "post-tool", 10, "^(run_command|write_file|edit_file)$")],
    PreInvocation: group("agy", "pre-invocation", 10).hooks,
    Stop: group("agy", "stop", 180).hooks,
  },
};

function ownedClaudeHook(value: unknown): boolean {
  const hook = record(value);
  const status = hook?.["statusMessage"];
  const args = hook?.["args"];
  return (
    (typeof status === "string" && status.startsWith(STATUS_PREFIX)) ||
    (Array.isArray(args) && args[0] === "-e" && args[1] === HOOK_LAUNCHER && args[2] === "cc")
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

export function claudeSettings(content: string | undefined, file: string): Record<string, unknown> {
  const existing = content === undefined ? {} : parseProjectJson(content, file);
  const hooks = record(existing["hooks"] ?? {});
  const permissions = record(existing["permissions"] ?? {});
  if (!hooks || !permissions) throw new UsageError(`${file} hooks and permissions must be objects`);
  const deny = permissions["deny"] ?? [];
  if (!Array.isArray(deny) || deny.some((entry: unknown) => typeof entry !== "string")) {
    throw new UsageError(`${file} permissions.deny must be an array of strings`);
  }
  return {
    ...existing,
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
      deny: [...deny, ...CC_DENY.filter((rule) => !deny.includes(rule))],
    },
  };
}
