import { execFile, spawnSync } from "node:child_process";
import { constants, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { childEnv } from "../../cli/child-env.ts";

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

  git(cwd: string, args: readonly string[], expectedFailure?: number): string | null {
    const result = spawnSync("git", ["-C", cwd, "-c", "core.fsmonitor=false", ...args], {
      encoding: "utf8",
      env: childEnv({ GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" }),
      timeout: this.remaining(),
      killSignal: "SIGKILL",
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
    });
    if (result.error) {
      const code = (result.error as NodeJS.ErrnoException).code;
      throw new Error(`Git is unavailable or did not complete (${code ?? "error"})`);
    }
    if (result.status === expectedFailure) return null;
    if (result.status !== 0) throw new Error(`Git ${args[0]} failed (exit ${result.status})`);
    return result.stdout;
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
