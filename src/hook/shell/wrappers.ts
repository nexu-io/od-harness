// Wrapper stripping, shell-invocation unwrapping, and write-target extraction (Plan 2.1.3 & 2.1.6).
import { joinPaths, pathBasename } from "../paths.ts";
import type { AnalyzedEnvAssignment, ResolvedArg } from "./types.ts";

export const SHELL_INTERPRETERS: ReadonlySet<string> = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "ash",
  "mksh",
]);

function commandBasename(rawName: string): string {
  const base = pathBasename(rawName);
  return base.toLowerCase().endsWith(".exe") ? base.slice(0, -4) : base;
}

export interface UnwrapResult {
  readonly cmdName: string | null;
  readonly rawCmdName: string | null;
  readonly args: readonly ResolvedArg[];
  readonly wrappers: readonly string[];
  readonly extraAssignments: readonly AnalyzedEnvAssignment[];
  readonly cwdOverride?: string;
  /** Additional shell scripts to parse recursively (e.g. `env -S`, `flock -c`, `watch`, `npx -c`). */
  readonly nestedScripts: readonly { readonly script: string | null; readonly raw: string }[];
  /** Additional sub-commands to analyze (e.g. `find ... -exec <cmd> \;`). */
  readonly extraCommands: readonly {
    readonly args: readonly ResolvedArg[];
    readonly raw: string;
  }[];
  /** True when the command is a read-only query like `command -v git` and should not be treated as execution. */
  readonly queryOnly: boolean;
}

function splitEnvAssignment(arg: ResolvedArg): AnalyzedEnvAssignment | null {
  const text = arg.value ?? arg.raw;
  const eq = text.indexOf("=");
  if (eq <= 0) return null;
  const name = text.slice(0, eq);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return null;
  return {
    name,
    value: arg.isStatic && arg.value !== null ? arg.value.slice(eq + 1) : null,
    raw: arg.raw,
    source: "env",
  };
}

function consumeWrapper(
  base: string,
  rest: readonly ResolvedArg[],
  extraAssignments: AnalyzedEnvAssignment[],
  nestedScripts: { script: string | null; raw: string }[],
  extraCommands: { args: readonly ResolvedArg[]; raw: string }[],
): { nextIndex: number; queryOnly?: boolean; cwdOverride?: string } | null {
  let i = 0;

  switch (base) {
    case "env": {
      let cwdOverride: string | undefined;
      while (i < rest.length) {
        const a = rest[i];
        const v = a?.value;
        if (!a) break;
        if (v === "--") {
          i++;
          break;
        }
        if (
          v === "-i" ||
          v === "-" ||
          v === "-0" ||
          v === "--ignore-environment" ||
          v === "--null" ||
          v === "-v" ||
          v === "--debug"
        ) {
          i++;
          continue;
        }
        if (v === "-u" || v === "--unset") {
          i += 2;
          continue;
        }
        if (v?.startsWith("--unset=")) {
          i++;
          continue;
        }
        if (v === "-C" || v === "--chdir") {
          cwdOverride = rest[i + 1]?.value ?? undefined;
          i += 2;
          continue;
        }
        if (v?.startsWith("--chdir=")) {
          cwdOverride = v.slice("--chdir=".length);
          i++;
          continue;
        }
        if (v === "-S" || v === "--split-string") {
          const s = rest[i + 1];
          nestedScripts.push({ script: s?.isStatic ? s.value : null, raw: s?.raw ?? "" });
          return { nextIndex: rest.length, ...(cwdOverride ? { cwdOverride } : {}) };
        }
        if (v?.startsWith("--split-string=")) {
          const s = v.slice("--split-string=".length);
          nestedScripts.push({ script: a.isStatic ? s : null, raw: a.raw });
          return { nextIndex: rest.length, ...(cwdOverride ? { cwdOverride } : {}) };
        }
        if (v?.startsWith("-") && v.length > 1) {
          i++;
          continue;
        }
        const assign = splitEnvAssignment(a);
        if (assign) {
          extraAssignments.push(assign);
          i++;
          continue;
        }
        break;
      }
      return { nextIndex: i, ...(cwdOverride ? { cwdOverride } : {}) };
    }

    case "sudo":
    case "doas": {
      const valueFlags = new Set(["-u", "-g", "-C", "-h", "-p", "-r", "-t", "-U", "-D", "-T"]);
      while (i < rest.length) {
        const a = rest[i];
        const v = a?.value;
        if (!a) break;
        if (v === "--") {
          i++;
          break;
        }
        if (v && valueFlags.has(v)) {
          i += 2;
          continue;
        }
        if (v?.startsWith("-")) {
          i++;
          continue;
        }
        const assign = splitEnvAssignment(a);
        if (assign) {
          extraAssignments.push(assign);
          i++;
          continue;
        }
        break;
      }
      return { nextIndex: i };
    }

    case "command": {
      while (i < rest.length) {
        const v = rest[i]?.value;
        if (v === "--") {
          i++;
          break;
        }
        if (v === "-v" || v === "-V" || v === "-pv" || v === "-pV") {
          return { nextIndex: rest.length, queryOnly: true };
        }
        if (v === "-p") {
          i++;
          continue;
        }
        break;
      }
      return { nextIndex: i };
    }

    case "builtin":
    case "nohup":
    case "noglob":
    case "nocorrect":
      return { nextIndex: 0 };

    case "time": {
      if (rest[0]?.value === "-p") i = 1;
      if (rest[i]?.value === "--") i++;
      return { nextIndex: i };
    }

    case "nice": {
      while (i < rest.length) {
        const v = rest[i]?.value;
        if (v === "--") {
          i++;
          break;
        }
        if (v === "-n" || v === "--adjustment") {
          i += 2;
          continue;
        }
        if (v?.startsWith("--adjustment=") || /^-\d+$/.test(v ?? "")) {
          i++;
          continue;
        }
        break;
      }
      return { nextIndex: i };
    }

    case "timeout": {
      const valueFlags = new Set(["-s", "--signal", "-k", "--kill-after"]);
      while (i < rest.length) {
        const v = rest[i]?.value;
        if (v === "--") {
          i++;
          break;
        }
        if (v && valueFlags.has(v)) {
          i += 2;
          continue;
        }
        if (v?.startsWith("-")) {
          i++;
          continue;
        }
        break;
      }
      // Skip duration positional argument
      if (i < rest.length) i++;
      return { nextIndex: i };
    }

    case "stdbuf": {
      const valueFlags = new Set(["-i", "-o", "-e", "--input", "--output", "--error"]);
      while (i < rest.length) {
        const v = rest[i]?.value;
        if (v === "--") {
          i++;
          break;
        }
        if (v && valueFlags.has(v)) {
          i += 2;
          continue;
        }
        if (v?.startsWith("-")) {
          i++;
          continue;
        }
        break;
      }
      return { nextIndex: i };
    }

    case "exec": {
      while (i < rest.length) {
        const v = rest[i]?.value;
        if (v === "--") {
          i++;
          break;
        }
        if (v === "-a") {
          i += 2;
          continue;
        }
        if (v === "-c" || v === "-l") {
          i++;
          continue;
        }
        break;
      }
      return { nextIndex: i };
    }

    case "setsid": {
      while (i < rest.length) {
        const v = rest[i]?.value;
        if (v === "--") {
          i++;
          break;
        }
        if (v?.startsWith("-")) {
          i++;
          continue;
        }
        break;
      }
      return { nextIndex: i };
    }

    case "ionice": {
      const valueFlags = new Set(["-c", "-n", "-p", "-P", "-u"]);
      while (i < rest.length) {
        const v = rest[i]?.value;
        if (v === "--") {
          i++;
          break;
        }
        if (v && valueFlags.has(v)) {
          i += 2;
          continue;
        }
        if (v?.startsWith("-")) {
          i++;
          continue;
        }
        break;
      }
      return { nextIndex: i };
    }

    case "caffeinate": {
      const valueFlags = new Set(["-t", "-w"]);
      while (i < rest.length) {
        const v = rest[i]?.value;
        if (v === "--") {
          i++;
          break;
        }
        if (v && valueFlags.has(v)) {
          i += 2;
          continue;
        }
        if (v?.startsWith("-")) {
          i++;
          continue;
        }
        break;
      }
      return { nextIndex: i };
    }

    case "flock": {
      const valueFlags = new Set(["-w", "--timeout", "--wait", "-E", "--conflict-exit-code"]);
      while (i < rest.length) {
        const v = rest[i]?.value;
        if (v === "--") {
          i++;
          break;
        }
        if (v === "-c" || v === "--command") {
          const s = rest[i + 1];
          nestedScripts.push({ script: s?.isStatic ? s.value : null, raw: s?.raw ?? "" });
          return { nextIndex: rest.length };
        }
        if (v && valueFlags.has(v)) {
          i += 2;
          continue;
        }
        if (v?.startsWith("-")) {
          i++;
          continue;
        }
        break;
      }
      // Skip lockfile / fd positional arg
      if (i < rest.length) i++;
      if (rest[i]?.value === "-c" || rest[i]?.value === "--command") {
        const s = rest[i + 1];
        nestedScripts.push({ script: s?.isStatic ? s.value : null, raw: s?.raw ?? "" });
        return { nextIndex: rest.length };
      }
      return { nextIndex: i };
    }

    case "watch": {
      let execMode = false;
      const valueFlags = new Set(["-n", "--interval", "-d", "--differences"]);
      while (i < rest.length) {
        const v = rest[i]?.value;
        if (v === "--") {
          i++;
          break;
        }
        if (v === "-x" || v === "--exec") {
          execMode = true;
          i++;
          continue;
        }
        if (v && valueFlags.has(v)) {
          i += 2;
          continue;
        }
        if (v?.startsWith("-")) {
          i++;
          continue;
        }
        break;
      }
      if (!execMode && i < rest.length) {
        const joined = rest.slice(i);
        const allStatic = joined.every((a) => a.isStatic && a.value !== null);
        nestedScripts.push({
          script: allStatic ? joined.map((a) => a.value ?? "").join(" ") : null,
          raw: joined.map((a) => a.raw).join(" "),
        });
        return { nextIndex: rest.length };
      }
      return { nextIndex: i };
    }

    case "xargs": {
      const valueFlags = new Set([
        "-I",
        "-J",
        "-L",
        "-l",
        "-n",
        "-P",
        "-s",
        "-d",
        "-E",
        "-a",
        "-R",
        "-S",
      ]);
      while (i < rest.length) {
        const v = rest[i]?.value;
        if (v === "--") {
          i++;
          break;
        }
        if (v && valueFlags.has(v)) {
          i += 2;
          continue;
        }
        if (v?.startsWith("-")) {
          i++;
          continue;
        }
        break;
      }
      return { nextIndex: i };
    }

    case "find": {
      // Extract every `-exec` / `-execdir` / `-ok` / `-okdir` subcommand up to `;` or `+`
      let j = 0;
      while (j < rest.length) {
        const v = rest[j]?.value;
        if (v === "-exec" || v === "-execdir" || v === "-ok" || v === "-okdir") {
          j++;
          const sub: ResolvedArg[] = [];
          while (j < rest.length) {
            const cur = rest[j];
            if (!cur || cur.value === ";" || cur.value === "+") {
              j++;
              break;
            }
            sub.push(cur);
            j++;
          }
          if (sub.length > 0) {
            extraCommands.push({ args: sub, raw: sub.map((a) => a.raw).join(" ") });
          }
          continue;
        }
        j++;
      }
      return null;
    }

    case "npx":
    case "bunx": {
      const valueFlags = new Set(["-p", "--package", "-c", "--call"]);
      while (i < rest.length) {
        const v = rest[i]?.value;
        if (v === "--") {
          i++;
          break;
        }
        if (v === "-c" || v === "--call") {
          const s = rest[i + 1];
          nestedScripts.push({ script: s?.isStatic ? s.value : null, raw: s?.raw ?? "" });
          return { nextIndex: rest.length };
        }
        if (v && valueFlags.has(v)) {
          i += 2;
          continue;
        }
        if (v?.startsWith("-")) {
          i++;
          continue;
        }
        break;
      }
      return { nextIndex: i };
    }

    case "corepack": {
      const sub = rest[0]?.value;
      if (sub === "pnpm" || sub === "yarn" || sub === "npm") {
        return { nextIndex: 0 };
      }
      return null;
    }

    case "pnpm": {
      // Skip pnpm global flags like `-C dir`, `--dir dir`, `--filter pkg`, `-r`, `-w`
      let k = 0;
      let cwdOverride: string | undefined;
      while (k < rest.length) {
        const v = rest[k]?.value;
        if (v === "-C" || v === "--dir") {
          cwdOverride = rest[k + 1]?.value ?? undefined;
          k += 2;
          continue;
        }
        if (v?.startsWith("--dir=")) {
          cwdOverride = v.slice("--dir=".length);
          k++;
          continue;
        }
        if (v === "--filter" || v === "-F") {
          k += 2;
          continue;
        }
        if (
          v === "-r" ||
          v === "-w" ||
          v === "--workspace-root" ||
          v === "--silent" ||
          v === "-s"
        ) {
          k++;
          continue;
        }
        break;
      }
      const sub = rest[k]?.value;
      if (sub === "exec" || sub === "dlx" || sub === "x") {
        let next = k + 1;
        while (next < rest.length && rest[next]?.value?.startsWith("-")) {
          if (rest[next]?.value === "--") {
            next++;
            break;
          }
          next++;
        }
        return { nextIndex: next, ...(cwdOverride ? { cwdOverride } : {}) };
      }
      return null;
    }

    case "npm": {
      let k = 0;
      while (k < rest.length && rest[k]?.value?.startsWith("-")) {
        const v = rest[k]?.value;
        if (v === "--prefix" || v === "-C" || v === "-w" || v === "--workspace") {
          k += 2;
          continue;
        }
        k++;
      }
      if (rest[k]?.value === "exec") {
        let next = k + 1;
        while (next < rest.length) {
          const v = rest[next]?.value;
          if (v === "--") {
            next++;
            break;
          }
          if (v === "-c" || v === "--call") {
            const s = rest[next + 1];
            nestedScripts.push({ script: s?.isStatic ? s.value : null, raw: s?.raw ?? "" });
            return { nextIndex: rest.length };
          }
          if (v === "-p" || v === "--package") {
            next += 2;
            continue;
          }
          if (v?.startsWith("-")) {
            next++;
            continue;
          }
          break;
        }
        return { nextIndex: next };
      }
      return null;
    }

    case "yarn": {
      const sub = rest[0]?.value;
      if (sub === "dlx" || sub === "exec") {
        let next = 1;
        while (next < rest.length && rest[next]?.value?.startsWith("-")) {
          if (rest[next]?.value === "--") {
            next++;
            break;
          }
          if (rest[next]?.value === "-p" || rest[next]?.value === "--package") {
            next += 2;
            continue;
          }
          next++;
        }
        return { nextIndex: next };
      }
      return null;
    }

    default:
      return null;
  }
}

export function unwrapCommand(resolvedArgs: readonly ResolvedArg[], baseCwd: string): UnwrapResult {
  const wrappers: string[] = [];
  const extraAssignments: AnalyzedEnvAssignment[] = [];
  const nestedScripts: { script: string | null; raw: string }[] = [];
  const extraCommands: { args: readonly ResolvedArg[]; raw: string }[] = [];
  let current = resolvedArgs;
  let cwdOverride: string | undefined;

  for (let guard = 0; guard < 16 && current.length > 0; guard++) {
    const first = current[0];
    if (!first || !first.isStatic || first.value === null) {
      return {
        cmdName: null,
        rawCmdName: first?.raw ?? null,
        args: current.slice(1),
        wrappers,
        extraAssignments,
        ...(cwdOverride ? { cwdOverride } : {}),
        nestedScripts,
        extraCommands,
        queryOnly: false,
      };
    }

    const base = commandBasename(first.value);
    const consumed = consumeWrapper(
      base,
      current.slice(1),
      extraAssignments,
      nestedScripts,
      extraCommands,
    );
    if (consumed === null) {
      return {
        cmdName: base,
        rawCmdName: first.value,
        args: current.slice(1),
        wrappers,
        extraAssignments,
        ...(cwdOverride ? { cwdOverride } : {}),
        nestedScripts,
        extraCommands,
        queryOnly: false,
      };
    }

    wrappers.push(base);
    if (consumed.cwdOverride) {
      cwdOverride = joinPaths(cwdOverride ?? baseCwd, consumed.cwdOverride);
    }
    if (consumed.queryOnly) {
      return {
        cmdName: null,
        rawCmdName: null,
        args: [],
        wrappers,
        extraAssignments,
        ...(cwdOverride ? { cwdOverride } : {}),
        nestedScripts,
        extraCommands,
        queryOnly: true,
      };
    }
    current = current.slice(1 + consumed.nextIndex);
  }

  return {
    cmdName: null,
    rawCmdName: null,
    args: [],
    wrappers,
    extraAssignments,
    ...(cwdOverride ? { cwdOverride } : {}),
    nestedScripts,
    extraCommands,
    queryOnly: false,
  };
}

/** Check if a shell command invokes `-c <script>` (e.g. `bash -lc '...'`, `sh -e -c '...'`). */
export function extractShellCScript(
  cmdName: string,
  args: readonly ResolvedArg[],
): { found: boolean; script: string | null; raw: string } {
  if (!SHELL_INTERPRETERS.has(cmdName)) {
    return { found: false, script: null, raw: "" };
  }

  let i = 0;
  let sawC = false;
  while (i < args.length) {
    const v = args[i]?.value;
    if (!v) break;
    if (v === "--") {
      i++;
      break;
    }
    if (v === "-o" || v === "+o" || v === "-O" || v === "+O") {
      i += 2;
      continue;
    }
    if (v.startsWith("--")) {
      i++;
      continue;
    }
    if ((v.startsWith("-") || v.startsWith("+")) && v.length > 1) {
      if (v.startsWith("-") && v.slice(1).includes("c")) {
        sawC = true;
        i++;
        continue;
      }
      i++;
      continue;
    }
    break;
  }

  if (!sawC) return { found: false, script: null, raw: "" };
  const scriptArg = args[i];
  if (!scriptArg) return { found: true, script: null, raw: "" };
  return {
    found: true,
    script: scriptArg.isStatic ? scriptArg.value : null,
    raw: scriptArg.raw,
  };
}
