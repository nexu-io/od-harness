import { execFile, spawn, spawnSync } from "node:child_process";
import { constants, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { childEnv } from "../../cli/child-env.ts";
import { windowsStopCommand } from "./windows-command.ts";

export function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

export function readOptional(file: string): string | undefined {
  try {
    if (!statSync(file).isFile()) throw new Error(`Expected a regular file at ${file}`);
    return readFileSync(file, {
      encoding: "utf8",
      flag: constants.O_RDONLY | constants.O_NONBLOCK,
    });
  } catch (error) {
    if (!missing(error)) throw error;
    return undefined;
  }
}

export function canonicalPath(file: string, links = 0): string {
  if (links > 40) throw new Error("Too many symbolic links in hook path");
  try {
    return realpathSync.native(file);
  } catch (error) {
    if (!missing(error)) throw error;
  }
  const parent = path.dirname(file);
  if (file === parent) return file;
  const actualParent = canonicalPath(parent, links);
  const leaf = path.basename(file);
  const candidate = path.join(actualParent, leaf);
  try {
    if (lstatSync(candidate).isSymbolicLink()) {
      return canonicalPath(path.resolve(actualParent, readlinkSync(candidate)), links + 1);
    }
  } catch (error) {
    if (!missing(error)) throw error;
  }
  return candidate;
}

export function canonicalAlias(target: string, cwd: string): string {
  const portable = target.replaceAll("\\", "/");
  const file = path.isAbsolute(portable) ? portable : `${cwd}/${portable}`;
  const resolved = canonicalPath(file);
  return resolved === path.resolve(file) ? target : resolved;
}

export class HookIO {
  readonly end: number;

  constructor(timeout: number) {
    this.end = performance.now() + timeout;
  }

  remaining(): number {
    const ms = Math.floor(this.end - performance.now());
    if (ms <= 0) throw new Error("hook exceeded its internal deadline");
    return ms;
  }

  git(
    cwd: string,
    args: readonly string[],
    expectedFailure: number | readonly number[] = [],
    options?: { env: Record<string, string>; input?: string; rejectStderr?: boolean },
  ): string | null {
    const result = spawnSync("git", ["-C", cwd, "-c", "core.fsmonitor=false", ...args], {
      encoding: "utf8",
      input: options?.input,
      env: childEnv({ GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", ...options?.env }),
      timeout: this.remaining(),
      killSignal: "SIGKILL",
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
    });
    if (result.error) {
      const code = (result.error as NodeJS.ErrnoException).code;
      throw new Error(`Git is unavailable or did not complete (${code ?? "error"})`);
    }
    const expectedExitCodes =
      typeof expectedFailure === "number" ? [expectedFailure] : expectedFailure;
    if (result.status !== null && expectedExitCodes.includes(result.status)) return null;
    if (result.status !== 0) throw new Error(`Git ${args[0]} failed (exit ${result.status})`);
    if (options?.rejectStderr && result.stderr)
      throw new Error(`Git ${args[0]} reported a read error`);
    return result.stdout;
  }

  commandTail(
    cwd: string,
    executable: string,
    args: readonly string[],
    env?: NodeJS.ProcessEnv,
  ): Promise<{ status: number; output: string }> {
    return new Promise((resolve, reject) => {
      const command =
        process.platform === "win32"
          ? windowsStopCommand(cwd, executable, args)
          : { executable, args };
      const { executable: file, args: argv, ...options } = command;
      const timeout = this.remaining();
      const child = spawn(file, argv, {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
        env,
        windowsHide: true,
        ...options,
      });
      const capacity = 32 * 1024;
      const collect = (tail: Buffer, chunk: Buffer): Buffer<ArrayBuffer> => {
        if (chunk.length >= capacity) return Buffer.from(chunk.subarray(-capacity));
        return Buffer.concat([
          tail.subarray(Math.max(0, tail.length + chunk.length - capacity)),
          chunk,
        ]);
      };
      let stdout = Buffer.alloc(0);
      let stderr = Buffer.alloc(0);
      child.stdout.on("data", (chunk: Buffer) => {
        stdout = collect(stdout, chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr = collect(stderr, chunk);
      });
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        child.stdout.destroy();
        child.stderr.destroy();
        reject(new Error("hook exceeded its internal deadline"));
      }, timeout);
      child.once("error", (error: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        reject(new Error(`Hook command could not complete (${error.code ?? "error"})`));
      });
      child.once("close", (status) => {
        clearTimeout(timer);
        if (status === null) {
          reject(new Error("Hook command could not complete (terminated)"));
          return;
        }
        resolve({ status, output: [stdout, stderr].filter((tail) => tail.length > 0).join("\n") });
      });
    });
  }

  command(
    cwd: string,
    executable: string,
    args: readonly string[],
    maxBuffer: number,
  ): Promise<{ status: number; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      execFile(
        executable,
        [...args],
        {
          cwd,
          encoding: "utf8",
          timeout: this.remaining(),
          killSignal: "SIGKILL",
          maxBuffer,
          windowsHide: true,
        },
        (err, stdout, stderr) => {
          const code = err?.code;
          if (err && typeof code !== "number") {
            reject(new Error(`Hook command could not complete (${code ?? "terminated"})`));
            return;
          }
          resolve({ status: typeof code === "number" ? code : 0, stdout, stderr });
        },
      );
    });
  }
}
