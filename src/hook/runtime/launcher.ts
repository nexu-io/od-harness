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

// Keep the command text stable for hook trust and review (ADR 0003).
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
  "od-harness hook could not run. The tool call is blocked until Node.js on PATH can run the hook.";

/** Marks the launcher process the supervisor starts; it is passed as an argument, never inherited. */
const AGY_WORKER = "od-harness-hook-worker";

// Antigravity 1.5.25 lets a workspace PreToolUse hook through when it exits non-zero, times out or
// prints no decision. Only one `{"decision":"deny"}` object on stdout with exit 0 blocks. A
// supervisor therefore owns the agent's stdout for pre-tool events: it runs the unchanged launcher
// in a worker process and commits only when the worker has exited with status 0 and closed its
// stdout and the whole output is one allow or deny object. A worker that fails after printing a
// decision is denied: the failure may have cut its checks short. Anything else (no output, partial or several objects, a
// load error, a stall, more than 1 MiB) gets a deny. Its own event loop only does I/O, so its
// deadline fires even when the hook blocks. The worker gets its own process group and pipes; when
// it exits, the group is killed, and a process left behind elsewhere cannot keep the agent's stdout
// or stderr open. The supervisor exits 0 only after its answer is written; any other exit means
// nothing was written and the shell prints the deny. SIGTERM, SIGINT and SIGHUP make it answer
// with a deny if it had not answered yet, and otherwise let the answer finish writing. Only a
// forced termination during its answer can leave a partial or second decision. The text must stay free of `$`, backquotes, double quotes, `%` and
// `!` for `sh -c` and `cmd /c`.
const AGY_SUPERVISOR = [
  "const cp=require('node:child_process'),[a,e]=process.argv.slice(1),code=process.execArgv[process.execArgv.indexOf('-e')+1],win=process.platform==='win32'",
  "const deny=r=>JSON.stringify({decision:'deny',reason:r+' The tool call is blocked.'})+'\\n'",
  "let done=false,reaped=false,size=0,ended=false,status,child;const out=[]",
  "const reap=()=>{if(reaped)return;reaped=true;try{if(win)child.kill('SIGKILL');else process.kill(-child.pid,'SIGKILL')}catch{}}",
  "const finish=s=>{if(done)return;done=true;clearTimeout(timer);if(child)reap();process.stdout.once('error',()=>process.exit(0));process.stdout.write(s,()=>process.exit(0))}",
  "const stop=r=>()=>{if(done===false)finish(deny(r))};process.on('uncaughtException',stop('od-harness hook supervisor failed.'));for(const g of ['SIGTERM','SIGINT','SIGHUP'])process.on(g,stop('od-harness hook was stopped.'))",
  `const timer=setTimeout(()=>finish(deny('od-harness hook did not decide within ${AGY_DEADLINE_MS / 1000} seconds.')),${AGY_DEADLINE_MS})`,
  "const parse=()=>{try{const o=JSON.parse(Buffer.concat(out).toString('utf8'));if(o&&typeof o==='object'&&(o.decision==='allow'||o.decision==='deny'))return JSON.stringify(o)+'\\n'}catch{}}",
  "const settle=()=>{if(ended===false||status===undefined)return;finish(status===0&&parse()||deny(status===2?'od-harness hook could not load. Run npm ci or pnpm install --frozen-lockfile.':status===0?'od-harness hook returned no decision.':'od-harness hook failed.'))}",
  `child=cp.spawn(process.execPath,['-e',code,a,e,'${AGY_WORKER}'],{stdio:['pipe','pipe','pipe'],detached:win===false,windowsHide:true})`,
  "child.on('error',()=>finish(deny('od-harness hook could not start.')))",
  "child.stdin.on('error',()=>{});process.stdin.on('error',()=>{});process.stdin.pipe(child.stdin)",
  "process.stderr.on('error',()=>{});child.stderr.on('data',d=>process.stderr.write(d))",
  `child.stdout.on('data',d=>{size+=d.length;if(size>${AGY_MAX_OUTPUT})return finish(deny('od-harness hook printed more than 1 MiB.'));out.push(d)})`,
  "child.stdout.on('end',()=>{ended=true;settle()});child.on('exit',c=>{status=c;reap();settle()})",
].join(";");

const AGY_PRE_LAUNCHER = `if(process.argv[3]==='${AGY_WORKER}'){${LAUNCHER}}else{${AGY_SUPERVISOR}}`;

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
  readonly onFailure?: "block";
}

function agyCommand(event: HookEventKind): string {
  if (event !== "pre-bash" && event !== "pre-edit") return `node -e "${LAUNCHER}" agy ${event}`;
  // A non-zero exit means the supervisor wrote nothing (Node.js missing or not executable, a crash
  // or a signal). `sh -c` prints the deny with the printf builtin. `cmd /c` has no `command`, so it
  // skips that part, also when a printf.exe is on PATH, and prints the deny with echo.
  const deny = JSON.stringify({ decision: "deny", reason: AGY_DENY_REASON });
  return `node -e "${AGY_PRE_LAUNCHER}" agy ${event} || command printf '%s\\n' '${deny}' || echo ${deny}`;
}

export function hookCommand(agent: "cc", event: HookEventKind): ExecHookCommand;
export function hookCommand(
  agent: "agy",
  event: HookEventKind,
): Omit<ShellHookCommand, "onFailure">;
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
  const failurePolicy =
    event === "pre-bash" || event === "pre-edit" ? { onFailure: "block" as const } : {};
  if (agent === "cc") {
    return {
      type: "command",
      command: "node",
      args: ["-e", LAUNCHER, agent, event],
      timeout: event === "stop" ? 180 : 5,
      ...failurePolicy,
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
    ...failurePolicy,
  };
}
