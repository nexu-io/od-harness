import { isAgentKind, isHookEventKind, type AgentKind, type HookEventKind } from "../types.ts";

const LAUNCHER = [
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
  return {
    type: "command",
    command: `node -e "${LAUNCHER}" ${agent} ${event}`,
    timeout: event === "stop" ? 180 : 10,
  };
}
