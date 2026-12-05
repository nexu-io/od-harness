import { execFile } from "node:child_process";
import path from "node:path";
import { childEnv } from "./child-env.ts";

export interface ProcessOutput {
  code: number | null;
  stdout: string;
  stderr: string;
  problem: string | null;
}

export function invoke(
  cwd: string,
  base: string,
  bin: string,
  args: string[],
): Promise<ProcessOutput> {
  const env = childEnv({ HARNESS_BASE_REF: base });
  env.PATH = [path.join(cwd, "node_modules", ".bin"), env.PATH]
    .filter(Boolean)
    .join(path.delimiter);
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      { cwd, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : null) : 0;
        resolve({
          code,
          stdout,
          stderr,
          problem: code === null ? (error?.message ?? "Process aborted") : null,
        });
      },
    );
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
