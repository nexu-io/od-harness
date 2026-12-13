import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { childEnv } from "./child-env.ts";

export interface ProcessOutput {
  code: number | null;
  stdout: string;
  stderr: string;
  problem: string | null;
}

export type VerifyInvoke = (
  bin: string,
  args: string[],
  extraEnv?: Record<string, string>,
  timeout?: number,
) => Promise<ProcessOutput>;

export function vitestBin(cwd: string, config: string | undefined): string | undefined {
  const project = config ? path.dirname(path.resolve(cwd, config)) : cwd;
  for (const directory of new Set([project, cwd])) {
    try {
      const manifest = createRequire(path.join(directory, "package.json")).resolve(
        "vitest/package.json",
      );
      return path.join(path.dirname(manifest), "vitest.mjs");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "MODULE_NOT_FOUND" && code !== "ERR_PACKAGE_PATH_NOT_EXPORTED") throw error;
    }
  }
  return undefined;
}

export function invoke(
  cwd: string,
  base: string,
  bin: string,
  args: string[],
  extraEnv?: Record<string, string>,
  timeout = 0,
): Promise<ProcessOutput> {
  const env = childEnv({ ...extraEnv, HARNESS_BASE_REF: base });
  env.PATH = [path.join(cwd, "node_modules", ".bin"), env.PATH]
    .filter(Boolean)
    .join(path.delimiter);
  return new Promise((resolve) => {
    const child = execFile(
      bin,
      args,
      { cwd, env, timeout, killSignal: "SIGKILL", encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : null) : 0;
        let problem: string | null = null;
        if (code === null) {
          problem = error?.message ?? "Process aborted";
          if (timeout) {
            problem = error?.killed
              ? `timed out after ${timeout} ms`
              : String(error?.code ?? "terminated");
          }
        }
        resolve({ code, stdout, stderr, problem });
      },
    );
    if (timeout) child.stdin?.end();
  });
}

export function commandOutput(result: ProcessOutput): string {
  return [result.stderr.trim(), result.stdout.trim()].filter(Boolean).join("\n");
}

export function shellCommand(bin: string, args: string[]): string {
  return [bin, ...args]
    .map((arg) => (/^[\w+./=@:-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`))
    .join(" ");
}
