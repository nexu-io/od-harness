// Loaded only by a measured fixture's Node process. Keep the installed launcher, hook
// source on disk, wire output, audit log and all deadlines intact.
import childProcess from "node:child_process";
import { writeFileSync } from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

const phases: Record<string, number> = {};
const git: object[] = [];
const commands = new Set([
  "rev-parse",
  "status",
  "config",
  "ls-files",
  "ls-remote",
  "for-each-ref",
  "symbolic-ref",
  "rev-list",
  "show-ref",
  "merge-base",
  "diff",
  "log",
  "branch",
]);

// The spans are inclusive. In particular, Git calls also count towards the enclosing
// repository, policy or snapshot span. Record rejected and thrown calls too.
export function timed(name: string, fn: (...args: unknown[]) => unknown): typeof fn {
  return (...args) => {
    const start = performance.now();
    function finish() {
      phases[name] = (phases[name] ?? 0) + (performance.now() - start);
    }
    try {
      const result = fn(...args);
      if (result instanceof Promise) return result.finally(finish);
      finish();
      return result;
    } catch (error) {
      finish();
      throw error;
    }
  };
}

const targets = new Map<string, string[]>();
for (const [file, names] of Object.entries({
  "runtime/index": ["readStdin", "write"],
  "runtime/repository": ["repositories", "hookConfig"],
  "runtime/state": ["lockFile", "updateState"],
  "runtime/fingerprints": ["worktreeStatus", "worktreeSnapshot"],
  "runtime/protected": ["protectedSnapshot"],
  "runtime/session": ["beforeShell"],
  "runtime/decision-log": ["recordDecision"],
  "shell/package-scripts": ["readPackageScriptBodies"],
  define: ["evaluatePreToolCall"],
  "adapters/render": ["renderHookOutput"],
})) {
  targets.set(new URL(`../../src/hook/${file}.ts`, import.meta.url).href, names);
}

// Decorate named functions in memory, including private helpers. Never rewrite call sites.
registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    const names = targets.get(url);
    if (!names) return loaded;
    const source =
      typeof loaded.source === "string"
        ? loaded.source
        : Buffer.from(loaded.source as Uint8Array).toString();
    const wrap = names.map((name) => `${name} = timed("${name}", ${name});`).join("\n");
    return { ...loaded, source: `${source}\nimport {timed} from "${import.meta.url}";\n${wrap}\n` };
  },
});

childProcess.spawnSync = new Proxy(childProcess.spawnSync, {
  apply(spawn, receiver, args) {
    const start = performance.now();
    const result = Reflect.apply(spawn, receiver, args);
    if (args[0] === "git") {
      // HookIO prefixes every subcommand with -C <cwd> -c core.fsmonitor=false.
      const verb = args[1]?.[4];
      git.push({
        command: commands.has(verb) ? verb : "other",
        ms: performance.now() - start,
        budget: args[2]?.timeout,
        status: result.status,
        errno: result.error?.code,
      });
    }
    return result;
  },
});
syncBuiltinESMExports();

export async function runHook(agent: string, event: string): Promise<void> {
  const load = performance.now();
  const runtime = await import("../../src/hook/runtime/index.ts");
  const entered = performance.now();
  try {
    await runtime.runHook(agent, event);
  } finally {
    const runMs = performance.now() - entered;
    writeFileSync(
      path.join(tmpdir(), "phases.json"),
      JSON.stringify({
        nodeMs: load,
        loadMs: entered - load,
        runMs,
        phases,
        git,
      }),
    );
  }
}
