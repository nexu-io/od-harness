// git argv structure: `git [global options] <subcommand> [args]` (Plan 2.1.6), shared by the
// wrapper stripper (commands git runs for you) and the git rule evaluator.
//
// git's own global options (`-C`, `-c`, `--git-dir`, ...) are matched exactly: unlike subcommand
// options, git.c does not accept abbreviations for them.
import { isLongOption } from "./options.ts";
import type { ResolvedArg, WrapperCollector } from "./types.ts";

/** Global options that take the next argument as their value. */
const GIT_GLOBAL_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
  "--list-cmds",
  "--attr-source",
]);

/** Options that point git at another repository, work tree or executable directory (row 2). */
const GIT_REDIRECT_OPTIONS: readonly string[] = ["--git-dir", "--work-tree", "--exec-path"];

export interface GitArgv {
  /** Index of the subcommand in `args`, or -1 when there is none or it is hidden. */
  readonly subIndex: number;
  /** A dynamic word sits where an option or the subcommand belongs (`git $(printf push) ...`). */
  readonly opaque: boolean;
  /**
   * The first word up to and including the subcommand slot that contains an unquoted expansion
   * anywhere (`git -C $DIR ...`, `git ""$X ...`, `git $SUB ...`): the shell may have split it into
   * other options, such as `-c core.hooksPath=...`, so nothing about the invocation is known.
   */
  readonly unquoted: ResolvedArg | null;
  /** `-C` values in order. */
  readonly chdirs: readonly ResolvedArg[];
  readonly configPairs: readonly { readonly key: string; readonly raw: string }[];
  readonly configEnvs: readonly { readonly key: string; readonly raw: string }[];
  /** Redirecting options that were given (`--git-dir`, `--work-tree`, `--exec-path=<dir>`). */
  readonly redirects: readonly string[];
}

function configKey(text: string): string {
  const eq = text.indexOf("=");
  return eq === -1 ? text : text.slice(0, eq);
}

export function parseGitArgv(args: readonly ResolvedArg[]): GitArgv {
  const chdirs: ResolvedArg[] = [];
  const configPairs: { key: string; raw: string }[] = [];
  const configEnvs: { key: string; raw: string }[] = [];
  const redirects: string[] = [];
  let unquoted: ResolvedArg | null = null;
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (!a) break;
    const v = a.value;
    if (a.unquotedExpansion) unquoted ??= a;
    const next = args[i + 1];
    if (v !== null && GIT_GLOBAL_VALUE_OPTIONS.has(v) && next?.unquotedExpansion) unquoted ??= next;
    if (v === null && a.segments?.[0]?.startsWith("-C")) {
      chdirs.push(a);
      i++;
      continue;
    }
    if (v === null) {
      return { subIndex: -1, opaque: true, unquoted, chdirs, configPairs, configEnvs, redirects };
    }
    if (!v.startsWith("-")) break;

    if (v === "-C" || v === "-c" || v === "--config-env") {
      const value = args[i + 1];
      if (value) {
        if (v === "-C") chdirs.push(value);
        else
          (v === "-c" ? configPairs : configEnvs).push({
            key: configKey(value.value ?? value.raw),
            raw: value.raw,
          });
      }
      i += 2;
      continue;
    }
    if (v.startsWith("-C") && v.length > 2) {
      chdirs.push({ value: a.isStatic ? v.slice(2) : null, raw: a.raw, isStatic: a.isStatic });
      i++;
      continue;
    }
    if (v.startsWith("-c") && v.length > 2) {
      configPairs.push({ key: configKey(v.slice(2)), raw: a.raw });
      i++;
      continue;
    }
    if (v.startsWith("--config-env=")) {
      configEnvs.push({ key: configKey(v.slice("--config-env=".length)), raw: a.raw });
      i++;
      continue;
    }
    for (const option of GIT_REDIRECT_OPTIONS) {
      // `--exec-path` alone prints the directory; only `--exec-path=<dir>` redirects.
      if (v.startsWith(`${option}=`) || (v === option && option !== "--exec-path")) {
        redirects.push(option);
      }
    }
    i += GIT_GLOBAL_VALUE_OPTIONS.has(v) ? 2 : 1;
  }
  return {
    subIndex: i < args.length ? i : -1,
    opaque: false,
    unquoted,
    chdirs,
    configPairs,
    configEnvs,
    redirects,
  };
}

/** A command git runs for you: one argument is a shell script, several are an argv. */
function pushCommand(args: readonly ResolvedArg[], sink: WrapperCollector): void {
  const only = args.length === 1 ? args[0] : undefined;
  if (only) {
    sink.nestedScripts.push({ script: only.isStatic ? only.value : null, raw: only.raw });
  } else if (args.length > 1) {
    sink.extraCommands.push({ args, raw: args.map((a) => a.raw).join(" ") });
  }
}

/** `git rebase -x <cmd>` / `--exec <cmd>` / `--exec=<cmd>` / `-ix<cmd>`. */
function collectRebaseExec(rest: readonly ResolvedArg[], sink: WrapperCollector): void {
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const v = a?.value;
    if (!a || v === null || v === undefined) continue;
    if (v === "--") break;
    let script: ResolvedArg | null = null;
    if (v.startsWith("--") && isLongOption(v, "--exec")) {
      const eq = v.indexOf("=");
      script =
        eq === -1
          ? (rest[++i] ?? null)
          : { value: a.isStatic ? v.slice(eq + 1) : null, raw: a.raw, isStatic: a.isStatic };
    } else if (/^-[a-zA-Z]*x/.test(v) && !v.startsWith("--")) {
      const sticky = v.slice(v.indexOf("x") + 1);
      script =
        sticky === ""
          ? (rest[++i] ?? null)
          : { value: a.isStatic ? sticky : null, raw: a.raw, isStatic: a.isStatic };
    }
    if (script) {
      sink.nestedScripts.push({ script: script.isStatic ? script.value : null, raw: script.raw });
    }
  }
}

/**
 * Collect the shell commands a git subcommand runs for you: `rebase -x/--exec`, `bisect run` and
 * `submodule foreach`. git itself stays the analyzed command.
 */
export function collectGitNestedScripts(
  args: readonly ResolvedArg[],
  sink: WrapperCollector,
): void {
  const argv = parseGitArgv(args);
  if (argv.subIndex === -1) return;
  const sub = args[argv.subIndex]?.value;
  const rest = args.slice(argv.subIndex + 1);
  if (sub === "rebase") {
    collectRebaseExec(rest, sink);
  } else if (sub === "bisect" && rest[0]?.value === "run" && rest.length > 1) {
    pushCommand(rest.slice(1), sink);
  } else if (sub === "submodule") {
    const at = rest.findIndex((a) => a.value === "foreach");
    if (at === -1) return;
    let k = at + 1;
    while (
      rest[k]?.value === "--recursive" ||
      rest[k]?.value === "-q" ||
      rest[k]?.value === "--quiet"
    ) {
      k++;
    }
    pushCommand(rest.slice(k), sink);
  }
}
