import { execFile, type ExecFileOptions } from "node:child_process";

export interface ProcessTiming {
  spawnMs?: number;
  firstByteMs: number | null;
  exitMs?: number;
  killed?: boolean;
  errno?: string;
}

export interface HookResult {
  status: number;
  stdout: string;
  stderr: string;
}

// Keep the real shell, pipes and exit status. Only a normal process exit (including a
// non-zero exit) is a hook result. A timeout, signal or failed launch fails the test.
export function runHookProcess(
  executable: string,
  args: readonly string[],
  { input, timing, ...options }: ExecFileOptions & { input: string; timing?: ProcessTiming },
): Promise<HookResult> {
  return new Promise((resolve, reject) => {
    const start = timing ? performance.now() : 0;
    const child = execFile(
      executable,
      args,
      { ...options, encoding: "utf8" },
      (error, stdout, stderr) => {
        const status = error ? error.code : 0;
        if (timing) {
          timing.killed = child.killed || Boolean(error?.killed);
          if (typeof status === "string") timing.errno = status;
        }
        // A timed-out child can catch SIGTERM and exit zero, leaving error null.
        if (child.killed || error?.killed || error?.signal || typeof status !== "number") {
          reject(error ?? new Error("Hook process was killed before completion"));
          return;
        }
        resolve({ status, stdout, stderr });
      },
    );
    if (timing) {
      child.once("spawn", () => {
        timing.spawnMs = performance.now() - start;
      });
      child.stdout?.once("data", () => {
        timing.firstByteMs = performance.now() - start;
      });
      child.once("exit", () => {
        timing.exitMs = performance.now() - start;
      });
    }
    child.stdin?.on("error", (error: NodeJS.ErrnoException) => {
      // A launcher can exit before reading the payload, e.g. on a broken install.
      if (!["EPIPE", "EOF", "ECONNRESET", "ERR_STREAM_DESTROYED"].includes(error.code ?? "")) {
        reject(error);
      }
    });
    child.stdin?.end(input);
  });
}
