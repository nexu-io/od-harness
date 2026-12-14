import { execFile, type ExecFileOptions } from "node:child_process";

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
  { input, ...options }: ExecFileOptions & { input: string },
): Promise<HookResult> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      executable,
      args,
      { ...options, encoding: "utf8" },
      (error, stdout, stderr) => {
        const status = error ? error.code : 0;
        if (typeof status !== "number") {
          reject(error);
          return;
        }
        resolve({ status, stdout, stderr });
      },
    );
    child.stdin?.on("error", (error: NodeJS.ErrnoException) => {
      // A launcher can exit before reading the payload, e.g. on a broken install.
      if (error.code !== "EPIPE") reject(error);
    });
    child.stdin?.end(input);
  });
}
