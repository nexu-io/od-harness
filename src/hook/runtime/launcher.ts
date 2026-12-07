import { isAgentKind, isHookEventKind, type AgentKind, type HookEventKind } from "../types.ts";

const PRELUDE = [
  "const fs=require('node:fs'),p=require('node:path'),m=require('node:module'),u=require('node:url')",
  "const [a,e]=process.argv.slice(1),pre=e==='pre-bash'||e==='pre-edit'",
  "const route=['cc','codex','agy'].includes(a)&&(pre||['post-tool','stop','session-start','pre-invocation'].includes(e))",
  "const pkg='@opendesignai/harness',notice='od-harness is not installed. Hooks are inactive. Run npm ci or pnpm install --frozen-lockfile.'",
  "const output=o=>{process.stdout.once('error',()=>{});process.stdout.write(JSON.stringify(o)+'\\n')}",
  "function missing(){if(a!=='agy')return output({systemMessage:notice});if(pre)return output({decision:'allow',reason:notice});if(e==='session-start'||e==='pre-invocation')return output({injectSteps:[{systemMessage:{systemMessage:notice}}]});process.stderr.write(notice+'\\n')}",
];

const RUN = [
  "async function run(){if(!route)throw new Error('Unknown hook route');const base=a==='cc'?process.env.CLAUDE_PROJECT_DIR:process.cwd();if(!base||!p.isAbsolute(base)||!fs.statSync(base).isDirectory())throw new Error('Missing hook project directory');const r=m.createRequire(p.join(base,'package.json'));let f;try{f=r.resolve(pkg+'/hook')}catch(err){if(err.code!=='MODULE_NOT_FOUND')throw err;for(const dir of r.resolve.paths(pkg)||[]){try{fs.lstatSync(p.join(dir,pkg))}catch(stat){if(stat.code==='ENOENT'||stat.code==='ENOTDIR')continue;throw stat}throw err}return missing()}const hook=await import(u.pathToFileURL(f).href);await hook.runHook(a,e)}",
  "run().catch(fail)",
];

// Claude Code blocks on exit 2 and on `onFailure: "block"`; Codex blocks on exit 2. Both commands
// are part of each agent's trust or review surface, so this text must not change (ADR 0003).
const LAUNCHER = [
  ...PRELUDE,
  "function fail(err){process.stderr.write('od-harness hook could not load ('+(err.code||err.name||'error')+'). Run npm ci or pnpm install --frozen-lockfile.\\n');process.exitCode=pre||!route?2:0}",
  ...RUN,
].join(";");

/** Hook timeout Antigravity gets for pre-tool events, in seconds. */
const AGY_PRE_TIMEOUT_S = 10;
/** Launcher watchdog for Antigravity pre-tool events: answers before the hook timeout fires. */
const AGY_WATCHDOG_MS = 9_000;

const AGY_DENY_REASON =
  "od-harness hook could not start Node.js. The tool call is blocked until Node.js is on PATH.";

// Antigravity 1.5.25 lets a workspace PreToolUse hook through when it exits non-zero, times out or
// prints no decision. Only an explicit `{"decision":"deny"}` on stdout with exit 0 blocks. The
// launcher therefore answers every pre-tool failure with that decision, at most once: a load
// failure, an exit without a decision (including `process.exit` with any code), and a stall, which
// a watchdog answers before Antigravity's own timeout.
const AGY_LAUNCHER = [
  ...PRELUDE,
  "let sent=false;const raw=process.stdout.write.bind(process.stdout)",
  "process.stdout.write=(c,...r)=>{if(sent){const cb=r.find(f=>typeof f==='function');if(cb)cb();return true}if(String(c).length>0)sent=true;return raw(c,...r)}",
  "const deny=r=>{process.exitCode=0;if(!sent)output({decision:'deny',reason:r})}",
  "if(pre)process.on('exit',()=>{process.exitCode=0;if(sent)return;sent=true;try{fs.writeSync(1,JSON.stringify({decision:'deny',reason:'od-harness hook exited without a decision. The tool call is blocked.'})+'\\n')}catch{}})",
  `if(pre)setTimeout(()=>{if(sent)return;sent=true;process.stdout.once('error',()=>process.exit(0));raw(JSON.stringify({decision:'deny',reason:'od-harness hook did not decide within ${AGY_WATCHDOG_MS / 1000} seconds. The tool call is blocked.'})+'\\n',()=>process.exit(0))},${AGY_WATCHDOG_MS}).unref()`,
  "function fail(err){const msg='od-harness hook could not load ('+(err.code||err.name||'error')+'). Run npm ci or pnpm install --frozen-lockfile.';process.stderr.write(msg+'\\n');if(pre||!route)return deny(msg+' The tool call is blocked.');process.exitCode=0}",
  ...RUN,
].join(";");

interface ExecHookCommand {
  readonly type: "command";
  readonly command: "node";
  readonly args: readonly string[];
  readonly timeout: number;
  readonly onFailure?: "block";
}

interface ShellHookCommand {
  readonly type: "command";
  readonly command: string;
  readonly timeout: number;
}

function agyCommand(event: HookEventKind): string {
  const launch = `node -e "${AGY_LAUNCHER}" agy ${event}`;
  if (event !== "pre-bash" && event !== "pre-edit") return launch;
  // Antigravity runs hooks with `sh -c` on Unix. When Node.js itself cannot start, the shell answers
  // with an explicit deny. On Windows (`cmd /c`) `printf` is missing, so this case still fails open.
  const deny = JSON.stringify({ decision: "deny", reason: AGY_DENY_REASON });
  return `${launch} || printf '%s\\n' '${deny}'`;
}

export function hookCommand(agent: "cc", event: HookEventKind): ExecHookCommand;
export function hookCommand(agent: "codex" | "agy", event: HookEventKind): ShellHookCommand;
export function hookCommand(
  agent: AgentKind,
  event: HookEventKind,
): ExecHookCommand | ShellHookCommand;
export function hookCommand(
  agent: AgentKind,
  event: HookEventKind,
): ExecHookCommand | ShellHookCommand {
  if (!isAgentKind(agent) || !isHookEventKind(event)) throw new Error("Unknown hook route");
  if (agent === "cc") {
    return {
      type: "command",
      command: "node",
      args: ["-e", LAUNCHER, agent, event],
      timeout: event === "stop" ? 180 : 5,
      ...(event === "pre-bash" || event === "pre-edit" ? { onFailure: "block" } : {}),
    };
  }
  if (agent === "agy") {
    return {
      type: "command",
      command: agyCommand(event),
      timeout: event === "stop" ? 180 : AGY_PRE_TIMEOUT_S,
    };
  }
  return {
    type: "command",
    command: `node -e "${LAUNCHER}" ${agent} ${event}`,
    timeout: event === "stop" ? 180 : 10,
  };
}
