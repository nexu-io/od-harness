// Option parsing for shell interpreters: `-c <script>`, script operands and `-s` (Plan 2.1.6).
import type { ResolvedArg } from "./types.ts";

export const SHELL_INTERPRETERS: ReadonlySet<string> = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "ash",
  "mksh",
]);

/** bash long options that take a value in the next argument. */
const SHELL_LONG_VALUE_OPTIONS: ReadonlySet<string> = new Set(["--rcfile", "--init-file"]);

export interface ShellInvocation {
  /** True when `-c` (alone or in a short-option cluster such as `-lc`) was given. */
  readonly found: boolean;
  /** The `-c` script when it is static. */
  readonly script: string | null;
  readonly raw: string;
  /** Index of the `-c` script argument, or of the script operand when there is no `-c`; -1 if none. */
  readonly operandIndex: number;
  /** True when `-s` was given (read commands from stdin even with operands). */
  readonly readsStdin: boolean;
}

function isShortCluster(v: string): boolean {
  return (v.startsWith("-") || v.startsWith("+")) && !v.startsWith("--") && v.length > 1;
}

function hasCInCluster(v: string): boolean {
  return v.startsWith("-") && !v.startsWith("--") && v.slice(1).includes("c");
}

/**
 * Parse a shell interpreter's arguments (`bash -lc '...'`, `sh -e -c '...'`, `bash --rcfile f -c '...'`).
 * An unknown long option followed by a non-option argument is read as taking that argument as its
 * value when a `-c` cluster still follows, so `bash --unknown x -c '...'` cannot hide the script.
 */
export function extractShellCScript(
  cmdName: string,
  args: readonly ResolvedArg[],
): ShellInvocation {
  const none: ShellInvocation = {
    found: false,
    script: null,
    raw: "",
    operandIndex: -1,
    readsStdin: false,
  };
  if (!SHELL_INTERPRETERS.has(cmdName)) return none;

  let i = 0;
  let sawC = false;
  let readsStdin = false;
  while (i < args.length) {
    const a = args[i];
    const v = a?.value;
    if (!a || v === null || v === undefined) break;
    if (v === "--" || v === "-") {
      i++;
      break;
    }
    if (v === "-o" || v === "+o" || v === "-O" || v === "+O") {
      i += 2;
      continue;
    }
    if (v.startsWith("--")) {
      if (SHELL_LONG_VALUE_OPTIONS.has(v)) {
        i += 2;
        continue;
      }
      const next = args[i + 1]?.value;
      const followedByC = args.slice(i + 2).some((x) => x.value !== null && hasCInCluster(x.value));
      if (next !== null && next !== undefined && !next.startsWith("-") && followedByC) {
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    if (isShortCluster(v)) {
      if (hasCInCluster(v)) sawC = true;
      if (v.startsWith("-") && v.slice(1).includes("s")) readsStdin = true;
      i++;
      continue;
    }
    break;
  }

  if (!sawC) {
    return { ...none, operandIndex: i < args.length ? i : -1, readsStdin };
  }
  const scriptArg = args[i];
  if (!scriptArg) {
    return { found: true, script: null, raw: "", operandIndex: -1, readsStdin };
  }
  return {
    found: true,
    script: scriptArg.isStatic ? scriptArg.value : null,
    raw: scriptArg.raw,
    operandIndex: i,
    readsStdin,
  };
}
