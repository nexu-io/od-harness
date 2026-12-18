// Wrapper stripping: commands that run another command (Plan 2.1.6).
import { isAbsolutePath, joinPaths, pathBasename } from "../paths.ts";
import { collectGitNestedScripts } from "./git-argv.ts";
import { isLongOption } from "./options.ts";
import type {
  AnalyzedEnvAssignment,
  ResolvedArg,
  WrapperCollector,
  WrapperDirectory,
  WrapperStep,
} from "./types.ts";
import { consumeScript, scanOptions, type OptionSpec } from "./wrapper-options.ts";
import { collectFindCommands } from "./wrappers-find.ts";
import {
  consumeCorepack,
  consumeNpm,
  consumeNpmExec,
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

/** The installed `od-harness` bin target, which also runs directly through its shebang. */
const HARNESS_ENTRY =
  /(?:^|[\\/])node_modules[\\/]@opendesignai[\\/]harness[\\/]dist[\\/]cli\.mjs$/i;
/**
 * Installed bins of the baseline-writing CLIs that `node` can run directly. Other bins (`tsx`,
 * `ts-node`, `vite-node`) accept inline code, so they stay with the `node` inline-code checks.
 */
const NODE_BIN_SCRIPT = /(?:^|[\\/])node_modules[\\/]\.bin[\\/](?:od-harness|oxlint)$/i;
/** `node` options that take the next word as their value. */
const NODE_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "-r",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "-C",
  "--conditions",
  "--env-file",
  "--title",
]);
/** `node` options known to take no value. */
const NODE_FLAG_OPTIONS: ReadonlySet<string> = new Set([
  "--enable-source-maps",
  "--experimental-strip-types",
  "--no-experimental-strip-types",
  "--no-deprecation",
  "--no-warnings",
  "--preserve-symlinks",
  "--preserve-symlinks-main",
  "--trace-deprecation",
  "--trace-uncaught",
  "--trace-warnings",
]);

/**
 * `node [options] <script>`: unwrap an installed CLI only when the script operand is certain.
 * Inline code (`-e`, `-p`, `-pe`, `--eval`, `--print`), stdin, short option clusters and
 * options whose value form is unknown keep the existing `node` checks.
 */
function consumeNode(rest: readonly ResolvedArg[]): WrapperStep | null {
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i];
    if (!word?.isStatic || word.value === null) return null;
    const value = word.value;
    if (value === "--") i++;
    else if (value.startsWith("-")) {
      if (NODE_VALUE_OPTIONS.has(value)) {
        // `--require -e ...` fails in Node; keep the inline-code checks for it.
        if (rest[i + 1]?.value?.startsWith("-") !== false) return null;
        i++;
      } else if (
        !NODE_FLAG_OPTIONS.has(value) &&
        !(/^--[\w-]+=/.test(value) && !/^--(?:eval|print)=/.test(value))
      )
        return null;
      continue;
    }
    const script = rest[i];
    if (!script?.isStatic || !script.value) return null;
    const path = script.value;
    return HARNESS_ENTRY.test(path) || NODE_BIN_SCRIPT.test(path) ? { nextIndex: i } : null;
  }
  return null;
}

/**
 * Normalize a command word to the name rules compare against: basename, lowercase (macOS and
 * Windows resolve `GIT` to `git`; no Linux system ships an upper-case `GIT`), no `.exe`, and
 * GNU `g`-prefixed tools mapped to their plain names.
 */
function commandBasename(rawName: string, runner: string | undefined): string {
  if (
    runner &&
    ["npx", "npm", "pnpm", "yarn", "bunx"].includes(runner) &&
    /^@opendesignai\/harness(?:@.+)?$/i.test(rawName)
  )
    return "od-harness";
  if (HARNESS_ENTRY.test(rawName)) return "od-harness";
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
  readonly cwd: { cwd: string; unknown: boolean };
  /** Additional shell scripts to parse recursively (e.g. `env -S`, `flock -c`, `watch`, `npx -c`). */
  readonly nestedScripts: readonly { readonly script: string | null; readonly raw: string }[];
  /** Additional sub-commands to analyze (e.g. `find ... -exec <cmd> \;`). */
  readonly extraCommands: readonly {
    readonly args: readonly ResolvedArg[];
    readonly raw: string;
    readonly cwd: string;
    readonly cwdUnknown: boolean;
  }[];
  /** True when the command is a read-only query like `command -v git` and should not be treated as execution. */
  readonly queryOnly: boolean;
  /** Why the command is also checked by the keyword fallback (a word no wrapper option explains). */
  readonly opaqueReasons: readonly string[];
  /** More than `MAX_WRAPPER_LAYERS` wrappers: the command is denied without further analysis. */
  readonly overflow: boolean;
}

/**
 * Wrapper layers stripped from one command before it is denied outright (row 22). Every layer
 * consumes at least one word, so analysis always ends; the cap only bounds the work.
 */
export const MAX_WRAPPER_LAYERS = 256;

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
  const directory: WrapperDirectory = {};
  const done = (nextIndex: number): WrapperStep => ({
    nextIndex,
    ...directory,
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
        const target = inline ?? next?.value;
        if (target) directory.cwdOverride = target;
        else directory.cwdUnknown = true;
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
        if (ch === "C") {
          if (value) directory.cwdOverride = value;
          else directory.cwdUnknown = true;
        }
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

/** Option tables from the tools' manuals (GNU coreutils, util-linux, procps, BSD, sudo, doas). */
const SUDO_OPTIONS: OptionSpec = {
  shortValue: "CDghprRtTUu",
  longValue: [
    "--close-from",
    "--chdir",
    "--chroot",
    "--group",
    "--host",
    "--prompt",
    "--role",
    "--type",
    "--command-timeout",
    "--other-user",
    "--user",
  ],
  longFlag: [
    "--askpass",
    "--background",
    "--bell",
    "--preserve-env",
    "--edit",
    "--set-home",
    "--help",
    "--login",
    "--remove-timestamp",
    "--reset-timestamp",
    "--list",
    "--non-interactive",
    "--no-update",
    "--preserve-groups",
    "--stdin",
    "--shell",
    "--version",
    "--validate",
  ],
};
const DOAS_OPTIONS: OptionSpec = { shortValue: "aCu" };
const NICE_OPTIONS: OptionSpec = {
  shortValue: "n",
  longValue: ["--adjustment"],
  longFlag: ["--help", "--version"],
  numeric: true,
};
/** BSD `time [-al] [-h | -p] [-o file]`, GNU `time [-apqvV] [-f format] [-o file]`. */
const TIME_OPTIONS: OptionSpec = {
  shortValue: "fo",
  longValue: ["--format", "--output"],
  longFlag: ["--portability", "--append", "--verbose", "--quiet", "--help", "--version"],
};
const TIMEOUT_OPTIONS: OptionSpec = {
  shortValue: "ks",
  longValue: ["--kill-after", "--signal"],
  longFlag: ["--foreground", "--preserve-status", "--verbose", "--help", "--version"],
};
const STDBUF_OPTIONS: OptionSpec = {
  shortValue: "ieo",
  longValue: ["--input", "--output", "--error"],
  longFlag: ["--help", "--version"],
};
/** bash `exec [-cl] [-a name]`. */
const EXEC_OPTIONS: OptionSpec = { shortValue: "a" };
const SETSID_OPTIONS: OptionSpec = {
  longFlag: ["--ctty", "--fork", "--wait", "--help", "--version"],
};
const IONICE_OPTIONS: OptionSpec = {
  shortValue: "cnpPu",
  longValue: ["--class", "--classdata", "--pid", "--pgid", "--uid"],
  longFlag: ["--ignore", "--help", "--version"],
};
const CAFFEINATE_OPTIONS: OptionSpec = { shortValue: "tw" };
const FLOCK_OPTIONS: OptionSpec = {
  shortValue: "wE",
  longValue: ["--timeout", "--wait", "--conflict-exit-code"],
  longFlag: [
    "--shared",
    "--exclusive",
    "--unlock",
    "--nonblock",
    "--nb",
    "--close",
    "--no-fork",
    "--verbose",
    "--help",
    "--version",
  ],
};
/** procps `watch`; `-d[=permanent]` takes its optional value attached only. */
const WATCH_OPTIONS: OptionSpec = {
  shortValue: "nqs",
  longValue: ["--interval", "--equexit", "--shotsfile"],
  longFlag: [
    "--beep",
    "--color",
    "--no-color",
    "--differences",
    "--errexit",
    "--chgexit",
    "--exec",
    "--precise",
    "--no-rerun",
    "--no-title",
    "--no-wrap",
    "--help",
    "--version",
  ],
};
/** GNU and BSD xargs. GNU -l, -e and -i take an optional attached value. */
const XARGS_OPTIONS: OptionSpec = {
  shortValue: "adEIJLnPRsS",
  shortOptional: "lei",
  longValue: [
    "--arg-file",
    "--delimiter",
    "--max-args",
    "--max-procs",
    "--max-chars",
    "--process-slot-var",
  ],
  longFlag: [
    "--null",
    "--open-tty",
    "--interactive",
    "--no-run-if-empty",
    "--show-limits",
    "--verbose",
    "--exit",
    "--eof",
    "--replace",
    "--max-lines",
    "--help",
    "--version",
  ],
};

/** `sudo`/`doas` options, then `NAME=value` assignments; `-s`/`-i` without a command start a shell. */
function consumeSudo(
  rest: readonly ResolvedArg[],
  spec: OptionSpec,
  sink: WrapperCollector,
): WrapperStep {
  const scanned = scanOptions(rest, spec);
  let i = scanned.nextIndex;
  while (i < rest.length) {
    const a = rest[i];
    const assign = a ? splitEnvAssignment(a) : null;
    if (!assign) break;
    sink.extraAssignments.push(assign);
    i++;
  }
  const shell =
    scanned.letters.has("s") ||
    scanned.letters.has("i") ||
    scanned.longs.has("--shell") ||
    scanned.longs.has("--login");
  return { nextIndex: i, ...(shell ? { impliedCommand: "sh" } : {}) };
}

const isScriptFlag = (v: string | null | undefined) => v === "-c" || isLongOption(v, "--command");

function consumeWrapper(
  base: string,
  rest: readonly ResolvedArg[],
  sink: WrapperCollector,
  opaqueReasons: string[],
): WrapperStep | null {
  switch (base) {
    case "od-harness": {
      // A dynamic word can supply a subcommand or an earlier separator.
      // Retain the whole invocation for the existing opaque-command checks.
      let dynamic = false;
      for (const [index, word] of rest.entries()) {
        if (!word.isStatic || word.value === null) {
          if (!dynamic) opaqueReasons.push("dynamic od-harness command or timer arguments");
          dynamic = true;
          continue;
        }
        if (index === 0 && word.value !== "perf") return null;
        if (index === 1 && word.value !== "run") return null;
        if (word.value === "--") return { nextIndex: index + 1 };
      }
      return null;
    }
    case "env":
      return consumeEnv(rest, sink);

    case "node":
      return consumeNode(rest);

    case "sudo":
      return consumeSudo(rest, SUDO_OPTIONS, sink);

    case "doas":
      return consumeSudo(rest, DOAS_OPTIONS, sink);

    case "command": {
      let i = 0;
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

    case "time":
      return scanOptions(rest, TIME_OPTIONS);

    case "nice":
      return scanOptions(rest, NICE_OPTIONS);

    case "timeout": {
      const i = scanOptions(rest, TIMEOUT_OPTIONS).nextIndex;
      // Skip the duration operand.
      return { nextIndex: i < rest.length ? i + 1 : i };
    }

    case "stdbuf":
      return scanOptions(rest, STDBUF_OPTIONS);

    case "exec":
      return scanOptions(rest, EXEC_OPTIONS);

    case "setsid":
      return scanOptions(rest, SETSID_OPTIONS);

    case "ionice":
      return scanOptions(rest, IONICE_OPTIONS);

    case "caffeinate":
      return scanOptions(rest, CAFFEINATE_OPTIONS);

    case "flock": {
      const scanned = scanOptions(rest, FLOCK_OPTIONS, { isScriptFlag, sink });
      let i = scanned.nextIndex;
      if (i >= rest.length) return scanned;
      // Skip the lock file / fd operand.
      i++;
      if (isScriptFlag(rest[i]?.value)) return consumeScript(rest, i + 1, sink);
      return { nextIndex: i };
    }

    case "watch": {
      const scanned = scanOptions(rest, WATCH_OPTIONS);
      const i = scanned.nextIndex;
      const execMode = scanned.letters.has("x") || scanned.longs.has("--exec");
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

    case "xargs":
      return scanOptions(rest, XARGS_OPTIONS);

    case "find":
      collectFindCommands(rest, sink);
      return null;

    case "git":
      collectGitNestedScripts(rest, sink);
      return null;

    case "arch":
      return consumeArch(rest, sink);

    case "npx":
      return consumeNpmExec(rest, sink);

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

// A relative option cannot recover a directory lost in an outer wrapper or cd.
function wrapperCwd(parent: UnwrapResult["cwd"], step: WrapperDirectory) {
  const target = step.cwdOverride;
  return {
    cwd: target ? joinPaths(parent.cwd, target) : parent.cwd,
    unknown: !!step.cwdUnknown || (parent.unknown && !(target && isAbsolutePath(target))),
  };
}

export function unwrapCommand(
  resolvedArgs: readonly ResolvedArg[],
  baseCwd: string,
  unknown = false,
): UnwrapResult {
  const wrappers: string[] = [];
  const sink: WrapperCollector = { extraAssignments: [], nestedScripts: [], extraCommands: [] };
  const opaqueReasons: string[] = [];
  let current = resolvedArgs;
  let cwd = { cwd: baseCwd, unknown };

  const result = (
    cmdName: string | null,
    rawCmdName: string | null,
    args: readonly ResolvedArg[],
    queryOnly = false,
    overflow = false,
  ): UnwrapResult => ({
    cmdName,
    rawCmdName,
    args,
    wrappers,
    extraAssignments: sink.extraAssignments,
    cwd,
    nestedScripts: sink.nestedScripts,
    extraCommands: sink.extraCommands.map((extra) => {
      const target = wrapperCwd(cwd, extra);
      return { args: extra.args, raw: extra.raw, cwd: target.cwd, cwdUnknown: target.unknown };
    }),
    queryOnly,
    opaqueReasons,
    overflow,
  });

  while (current.length > 0) {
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

    // After a wrapper, a "command name" that starts with `-` or is all digits is an option or value
    // the option tables do not explain (`timeout --unknown 9 ...`): keep the keyword fallback for
    // the whole command and go on with the words after it.
    if (wrappers.length > 0 && (first.value.startsWith("-") || /^\d+$/.test(first.value))) {
      opaqueReasons.push(`unexplained word '${first.value}' after wrapper '${wrappers.at(-1)}'`);
      current = current.slice(1);
      continue;
    }

    const base = commandBasename(first.value, wrappers.at(-1));
    const consumed = consumeWrapper(base, current.slice(1), sink, opaqueReasons);
    if (consumed === null) {
      return result(base, first.value, current.slice(1));
    }

    if (wrappers.length >= MAX_WRAPPER_LAYERS) return result(null, null, [], false, true);
    wrappers.push(base);
    cwd = wrapperCwd(cwd, consumed);
    if (consumed.queryOnly) {
      return result(null, null, [], true);
    }
    current = current.slice(1 + consumed.nextIndex);
    if (current.length === 0 && consumed.impliedCommand !== undefined) {
      return result(consumed.impliedCommand, consumed.impliedCommand, []);
    }
  }

  return result(null, null, []);
}
