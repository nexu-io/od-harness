// Wrapper stripping: commands that run another command (Plan 2.1.6).
import { joinPaths, pathBasename } from "../paths.ts";
import { collectGitNestedScripts } from "./git-argv.ts";
import { isLongOption } from "./options.ts";
import type { AnalyzedEnvAssignment, ResolvedArg, WrapperCollector, WrapperStep } from "./types.ts";
import { collectFindCommands } from "./wrappers-find.ts";
import {
  consumeCorepack,
  consumeNpm,
  consumeNpxLike,
  consumePnpm,
  consumeUv,
  consumeYarn,
} from "./wrappers-pkg.ts";

/** GNU coreutils/findutils/sed as installed by Homebrew with a `g` prefix (`gsed`, `gcp`, ...). */
const GNU_PREFIXED: ReadonlySet<string> = new Set([
  "gsed",
  "gcp",
  "gmv",
  "grm",
  "grmdir",
  "gunlink",
  "gln",
  "ginstall",
  "gtouch",
  "gtee",
  "gtruncate",
  "gdd",
  "genv",
  "gtimeout",
  "gnice",
  "gnohup",
  "gstdbuf",
  "gxargs",
  "gfind",
]);

/**
 * Normalize a command word to the name rules compare against: basename, lowercase (macOS and
 * Windows resolve `GIT` to `git`; no Linux system ships an upper-case `GIT`), no `.exe`, and
 * GNU `g`-prefixed tools mapped to their plain names.
 */
function commandBasename(rawName: string): string {
  const base = pathBasename(rawName).toLowerCase();
  const name = base.endsWith(".exe") ? base.slice(0, -4) : base;
  return GNU_PREFIXED.has(name) ? name.slice(1) : name;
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

/** env short options that take a value (GNU `-u`/`-C`/`-S`, BSD `-P`). */
const ENV_SHORT_VALUE_OPTIONS = "uCSP";

/** `env [options] [NAME=value ...] [command]`, including `-S`/`--split-string` scripts. */
function consumeEnv(rest: readonly ResolvedArg[], sink: WrapperCollector): WrapperStep {
  let cwdOverride: string | undefined;
  const done = (nextIndex: number): WrapperStep => ({
    nextIndex,
    ...(cwdOverride ? { cwdOverride } : {}),
  });
  const splitString = (text: string | null, raw: string): WrapperStep => {
    sink.nestedScripts.push({ script: text, raw });
    return done(rest.length);
  };
  let i = 0;
  while (i < rest.length) {
    const a = rest[i];
    const v = a?.value;
    if (!a) break;
    if (v === "--") return done(i + 1);
    if (v === null || v === undefined) {
      // `NAME=$value` with a dynamic value is still an assignment.
      const assign = splitEnvAssignment(a);
      if (!assign) break;
      sink.extraAssignments.push(assign);
      i++;
      continue;
    }
    if (v === "-") {
      i++;
      continue;
    }
    if (v.startsWith("--")) {
      const eq = v.indexOf("=");
      const inline = eq === -1 ? null : v.slice(eq + 1);
      const next = rest[i + 1];
      if (isLongOption(v, "--split-string")) {
        if (inline !== null) return splitString(a.isStatic ? inline : null, a.raw);
        return splitString(next?.isStatic ? next.value : null, next?.raw ?? "");
      }
      if (isLongOption(v, "--chdir")) {
        cwdOverride = inline ?? next?.value ?? undefined;
        i += inline === null ? 2 : 1;
        continue;
      }
      i += inline === null && isLongOption(v, "--unset") ? 2 : 1;
      continue;
    }
    if (v.startsWith("-") && v.length > 1) {
      // Short-option cluster such as `-i`, `-iS'...'` or `-u NAME`.
      let consumedNext = false;
      for (let c = 1; c < v.length; c++) {
        const ch = v[c] ?? "";
        if (!ENV_SHORT_VALUE_OPTIONS.includes(ch)) continue;
        const sticky = v.slice(c + 1);
        const next = rest[i + 1];
        const value = sticky !== "" ? (a.isStatic ? sticky : null) : (next?.value ?? null);
        if (sticky === "") consumedNext = true;
        if (ch === "S") {
          return sticky !== ""
            ? splitString(value, a.raw)
            : splitString(next?.isStatic ? value : null, next?.raw ?? "");
        }
        if (ch === "C" && value !== null) cwdOverride = value;
        break;
      }
      i += consumedNext ? 2 : 1;
      continue;
    }
    const assign = splitEnvAssignment(a);
    if (!assign) break;
    sink.extraAssignments.push(assign);
    i++;
  }
  return done(i);
}

/** macOS `arch [-arch name | -x86_64 | -arm64 ...] [-e NAME=value] [-d NAME] command`. */
function consumeArch(rest: readonly ResolvedArg[], sink: WrapperCollector): WrapperStep {
  let i = 0;
  while (i < rest.length) {
    const v = rest[i]?.value;
    if (v === "--") return { nextIndex: i + 1 };
    if (v === "-arch" || v === "-d") {
      i += 2;
      continue;
    }
    if (v === "-e") {
      const pair = rest[i + 1];
      const assign = pair ? splitEnvAssignment(pair) : null;
      if (assign) sink.extraAssignments.push(assign);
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

function consumeWrapper(
  base: string,
  rest: readonly ResolvedArg[],
  sink: WrapperCollector,
): WrapperStep | null {
  let i = 0;

  switch (base) {
    case "env":
      return consumeEnv(rest, sink);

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
          sink.extraAssignments.push(assign);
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
          sink.nestedScripts.push({ script: s?.isStatic ? s.value : null, raw: s?.raw ?? "" });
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
        sink.nestedScripts.push({ script: s?.isStatic ? s.value : null, raw: s?.raw ?? "" });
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
        sink.nestedScripts.push({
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

    case "find":
      collectFindCommands(rest, sink);
      return null;

    case "git":
      collectGitNestedScripts(rest, sink);
      return null;

    case "arch":
      return consumeArch(rest, sink);

    case "npx":
    case "bunx":
    case "uvx":
      return consumeNpxLike(rest, sink);

    case "uv":
      return consumeUv(rest);

    case "corepack":
      return consumeCorepack(rest);

    case "pnpm":
      return consumePnpm(rest, sink);

    case "npm":
      return consumeNpm(rest, sink);

    case "yarn":
      return consumeYarn(rest, sink);

    default:
      return null;
  }
}

export function unwrapCommand(resolvedArgs: readonly ResolvedArg[], baseCwd: string): UnwrapResult {
  const wrappers: string[] = [];
  const sink: WrapperCollector = { extraAssignments: [], nestedScripts: [], extraCommands: [] };
  let current = resolvedArgs;
  let cwdOverride: string | undefined;

  const result = (
    cmdName: string | null,
    rawCmdName: string | null,
    args: readonly ResolvedArg[],
    queryOnly = false,
  ): UnwrapResult => ({
    cmdName,
    rawCmdName,
    args,
    wrappers,
    extraAssignments: sink.extraAssignments,
    ...(cwdOverride ? { cwdOverride } : {}),
    nestedScripts: sink.nestedScripts,
    extraCommands: sink.extraCommands,
    queryOnly,
  });

  for (let guard = 0; guard < 16 && current.length > 0; guard++) {
    const first = current[0];
    if (!first || !first.isStatic || first.value === null) {
      return result(null, first?.raw ?? null, current.slice(1));
    }

    // A command word with whitespace (`npx 'git push origin main'`, `"$CMD"`) is read as a script.
    if (/\s/.test(first.value)) {
      const allStatic = current.every((a) => a.isStatic && a.value !== null);
      sink.nestedScripts.push({
        script: allStatic ? current.map((a) => a.value ?? "").join(" ") : null,
        raw: current.map((a) => a.raw).join(" "),
      });
      return result(null, null, []);
    }

    const base = commandBasename(first.value);
    const consumed = consumeWrapper(base, current.slice(1), sink);
    if (consumed === null) {
      return result(base, first.value, current.slice(1));
    }

    wrappers.push(base);
    if (consumed.cwdOverride) {
      cwdOverride = joinPaths(cwdOverride ?? baseCwd, consumed.cwdOverride);
    }
    if (consumed.queryOnly) {
      return result(null, null, [], true);
    }
    current = current.slice(1 + consumed.nextIndex);
  }

  return result(null, null, []);
}
