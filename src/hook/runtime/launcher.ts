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
/** The supervisor answers for a hook that has not decided by then; Antigravity waits 10 s. */
const AGY_DEADLINE_MS = 8_500;
/** Larger hook output is not a decision. */
const AGY_MAX_OUTPUT = 1024 * 1024;

const AGY_DENY_REASON =
  "od-harness hook could not start Node.js. The tool call is blocked until Node.js is on PATH.";

// Antigravity 1.5.25 lets a workspace PreToolUse hook through when it exits non-zero, times out or
// prints no decision. Only one `{"decision":"deny"}` object on stdout with exit 0 blocks. A
// supervisor therefore owns the agent's stdout for pre-tool events: it runs the unchanged launcher
// in a child process, collects its output, forwards one valid allow or deny decision and answers
// with deny for anything else (no output, partial or several objects, a load error, a stall). Its
// own event loop only does I/O, so its deadline fires even when the hook blocks. The text must stay
// free of `$`, backquotes, double quotes, `%` and `!` for `sh -c` and `cmd /c`.
const AGY_SUPERVISOR = [
  "const cp=require('node:child_process'),[a,e]=process.argv.slice(1),code=process.execArgv[process.execArgv.indexOf('-e')+1]",
  "const deny=r=>JSON.stringify({decision:'deny',reason:r+' The tool call is blocked.'})+'\\n'",
  "let done=false,size=0,child;const out=[]",
  "const finish=s=>{if(done)return;done=true;clearTimeout(timer);if(child)child.kill('SIGKILL');process.stdout.once('error',()=>process.exit(0));process.stdout.write(s,()=>process.exit(0))}",
  `const timer=setTimeout(()=>finish(deny('od-harness hook did not decide within ${AGY_DEADLINE_MS / 1000} seconds.')),${AGY_DEADLINE_MS})`,
  "const parse=()=>{try{const o=JSON.parse(Buffer.concat(out).toString('utf8'));if(o&&typeof o==='object'&&(o.decision==='allow'||o.decision==='deny'))return JSON.stringify(o)+'\\n'}catch{}}",
  "const settle=c=>finish(parse()||deny(c===2?'od-harness hook could not load. Run npm ci or pnpm install --frozen-lockfile.':'od-harness hook returned no decision.'))",
  "child=cp.spawn(process.execPath,['-e',code,a,e],{stdio:['pipe','pipe','inherit'],env:Object.assign({},process.env,{OD_HARNESS_HOOK_CHILD:'1'}),windowsHide:true})",
  "child.on('error',()=>finish(deny('od-harness hook could not start.')))",
  "child.stdin.on('error',()=>{});process.stdin.on('error',()=>{});process.stdin.pipe(child.stdin)",
  `child.stdout.on('data',d=>{size+=d.length;if(size>${AGY_MAX_OUTPUT})return finish(deny('od-harness hook printed more than 1 MiB.'));out.push(d);const s=parse();if(s)finish(s)})`,
  "child.on('exit',c=>setTimeout(()=>settle(c),200));child.on('close',settle)",
].join(";");

const AGY_PRE_LAUNCHER = `if(process.env.OD_HARNESS_HOOK_CHILD==='1'){${LAUNCHER}}else{${AGY_SUPERVISOR}}`;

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
  if (event !== "pre-bash" && event !== "pre-edit") return `node -e "${LAUNCHER}" agy ${event}`;
  // When Node.js is not found, `sh -c` (exit 127) prints the decision with printf; `cmd /c` has
  // neither `[` nor printf and prints it with echo.
  const deny = JSON.stringify({ decision: "deny", reason: AGY_DENY_REASON });
  return `node -e "${AGY_PRE_LAUNCHER}" agy ${event} || [ $? -ne 127 ] || printf '%s\\n' '${deny}' || echo ${deny}`;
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
