import { statSync } from "node:fs";
import { win32 as path } from "node:path";
import { childEnv } from "../../cli/child-env.ts";

const extensions = [".com", ".exe", ".bat", ".cmd"];
const unusablePathErrors = new Set(["EACCES", "EPERM", "EINVAL", "ENOTDIR"]);

function resolveExecutable(
  cwd: string,
  executable: string,
  searchPath: string,
  pathExt: string,
): string {
  const explicitPath = /[\\/:]/.test(executable);
  const extension = path.extname(executable).toLowerCase();
  const suffixes = extensions.includes(extension)
    ? [""]
    : pathExt
        .toLowerCase()
        .split(";")
        .filter((suffix) => extensions.includes(suffix));
  const directories = explicitPath
    ? [cwd]
    : searchPath
        .split(";")
        .map((entry) => entry.replace(/^"(.*)"$/, "$1"))
        .filter(Boolean);
  for (const directory of directories) {
    for (const suffix of suffixes) {
      const candidate = path.resolve(cwd, directory, executable + suffix);
      try {
        if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (explicitPath || !code || !unusablePathErrors.has(code)) throw error;
        break;
      }
    }
  }
  throw new Error("Hook command could not complete (ENOENT: Windows executable not found)");
}

function quoteBatchWord(value: string, location: string): string {
  // Quotes can break the cmd token, percent expands even in quotes, and a shim may enable
  // delayed expansion. Reject these and control characters before starting the interpreter.
  if (/["%!\x00-\x1f\x7f]/.test(value)) {
    throw new Error(
      `Windows Stop batch ${location} contains a quote, percent sign, exclamation mark, or control character. Use a native executable to pass this value.`,
    );
  }
  // cmd keeps operators literal inside quotes. A shim forwarding %* to a native program
  // needs doubled trailing backslashes so that program can parse the closing quote.
  return `"${value.replace(/\\+$/, "$&$&")}"`;
}

type StopCommand = {
  executable: string;
  args: readonly string[];
  argv0?: string;
  windowsVerbatimArguments?: boolean;
};

export function windowsStopCommand(
  cwd: string,
  executable: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = childEnv({}),
): StopCommand {
  const get = (name: string) =>
    env[name] ?? Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1];
  const file = resolveExecutable(
    cwd,
    executable,
    get("PATH") ?? "",
    get("PATHEXT") ?? extensions.join(";"),
  );
  if (!/\.(?:cmd|bat)$/i.test(file)) return { executable: file, args };

  const systemRoot = get("SYSTEMROOT");
  if (!systemRoot || !/^[a-z]:[\\/]/i.test(systemRoot)) {
    throw new Error(
      "Windows Stop batch commands require a drive-letter absolute SystemRoot to find cmd.exe",
    );
  }
  const words = [
    quoteBatchWord(file, "path"),
    ...args.map((arg, index) => quoteBatchWord(arg, `argument ${index + 1}`)),
  ];
  // /s strips the outer quote pair. The quoted absolute path and argv tokens remain intact.
  const cmdArgs = ["/d", "/s", "/v:off", "/c", `"${words.join(" ")}"`];
  if (["cmd.exe", ...cmdArgs].join(" ").length > 8191) {
    throw new Error("Windows Stop batch command exceeds the cmd.exe command-line length limit");
  }
  return {
    executable: path.join(systemRoot, "System32", "cmd.exe"),
    args: cmdArgs,
    argv0: "cmd.exe",
    windowsVerbatimArguments: true,
  };
}
