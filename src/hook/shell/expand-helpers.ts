// Pure helpers for the AST walker in `expand.ts`: walker state, redirect classification,
// static `echo`/`printf` output, parameter defaults and stdin-reading shells (Plan 2.1.6).
import { wordHasUnquotedGlob } from "./globs.ts";
import { parseShell } from "./parser.ts";
import { SHELL_INTERPRETERS, extractShellCScript } from "./shell-c.ts";
import { MAX_SHELL_DEPTH } from "./types.ts";
import type {
  CommandListNode,
  OpaqueSegment,
  ResolvedArg,
  ShellRedirect,
  ShellWord,
  SimpleCommandNode,
} from "./types.ts";
import { unwrapCommand } from "./wrappers.ts";

export function depthOverflow(raw: string, deny: boolean): OpaqueSegment {
  const reason = `shell nesting depth exceeded limit (${MAX_SHELL_DEPTH})`;
  if (!deny) return { raw, reason };
  return {
    raw,
    reason: `${reason} in a package script. Shorten the chain or run the nested script directly`,
    deny: true,
    scriptDepthExceeded: true,
  };
}

export interface ShellState {
  cwd: string;
  cwdUnknown: boolean;
  vars: Map<string, string | null>;
  /** Raw assignment text for variables bound to a dynamic value (`F=$(echo x)`, loop variables). */
  varSources: Map<string, string>;
  /** Positional parameters `$1...` when known (inside `sh -c '...' $0 $1 ...`), else `null`. */
  positional: readonly (string | null)[] | null;
  aliases: Map<string, string>;
  exportAll: boolean;
  /** Variables exported in this script (`export`, `declare -x`, `set -a`), visible to commands it runs. */
  env: Map<string, string | null>;
  depth: number;
}

export function createRootState(cwd: string): ShellState {
  return {
    cwd,
    cwdUnknown: false,
    vars: new Map(),
    varSources: new Map(),
    positional: null,
    aliases: new Map(),
    exportAll: false,
    env: new Map(),
    depth: 0,
  };
}

export function cloneState(state: ShellState): ShellState {
  return {
    cwd: state.cwd,
    cwdUnknown: state.cwdUnknown,
    vars: new Map(state.vars),
    varSources: new Map(state.varSources),
    positional: state.positional,
    aliases: new Map(state.aliases),
    exportAll: state.exportAll,
    env: new Map(state.env),
    depth: state.depth,
  };
}

/** Bind `$0`, `$1`... `$@`, `$*` for a script run as `sh -c '<script>' $0 $1 ...`. */
export function bindPositional(state: ShellState, args: readonly ResolvedArg[]): void {
  for (const name of ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "@", "*"]) {
    state.vars.delete(name);
    state.varSources.delete(name);
  }
  const values = args.map((a) => (a.isStatic ? a.value : null));
  values.forEach((v, k) => {
    if (k <= 9) state.vars.set(String(k), v);
  });
  const params = values.slice(1);
  state.positional = params;
  const joined = params.every((v) => v !== null) ? params.join(" ") : null;
  state.vars.set("@", joined);
  state.vars.set("*", joined);
}

const SKIP_REDIRECT_TARGETS = new Set([
  "/dev/null",
  "/dev/stdout",
  "/dev/stderr",
  "/dev/stdin",
  "/dev/tty",
]);

export function isWriteRedirect(redir: ShellRedirect, targetVal: string | null): boolean {
  if (
    redir.op === "<" ||
    redir.op === "<&" ||
    redir.op === "<<" ||
    redir.op === "<<-" ||
    redir.op === "<<<"
  ) {
    return false;
  }
  if (redir.op === ">&") {
    // `2>&1`, `>&2`, `>&-` duplicate or close an fd; only non-numeric targets write a file
    if (targetVal !== null && (/^\d+$/.test(targetVal) || targetVal === "-")) {
      return false;
    }
  }
  if (targetVal !== null) {
    if (SKIP_REDIRECT_TARGETS.has(targetVal) || targetVal.startsWith("/dev/fd/")) {
      return false;
    }
  }
  return true;
}

/** True for paths a shell reads its program from when they name stdin. */
export function isStdinPath(value: string | null | undefined): boolean {
  return value === "/dev/stdin" || value === "/dev/fd/0" || value === "-";
}

/** The script of a redirect target that is exactly one input process substitution `<(...)`. */
export function procsubScriptOf(word: ShellWord): string | null {
  const only = word.parts.length === 1 ? word.parts[0] : undefined;
  return only?.kind === "procsub" && only.direction === "<" ? only.script : null;
}

/** Decode simple `printf` format string when static (supports `%s`, `%%`, `\n`, `\t`). */
function renderStaticPrintf(args: readonly ResolvedArg[]): string | null {
  let i = 0;
  if (args[0]?.value === "--") i = 1;
  const fmtArg = args[i];
  if (!fmtArg || !fmtArg.isStatic || fmtArg.value === null) return null;
  const rest = args.slice(i + 1);
  if (!rest.every((a) => a.isStatic && a.value !== null)) return null;

  const fmt = fmtArg.value.replaceAll("\\n", "\n").replaceAll("\\t", "\t");
  let argIdx = 0;
  let out = "";
  for (let p = 0; p < fmt.length; p++) {
    const ch = fmt[p] ?? "";
    if (ch === "%" && p + 1 < fmt.length) {
      const spec = fmt[p + 1] ?? "";
      if (spec === "%") {
        out += "%";
        p++;
        continue;
      }
      if (spec === "s" || spec === "b") {
        out += rest[argIdx]?.value ?? "";
        argIdx++;
        p++;
        continue;
      }
      return null;
    }
    out += ch;
  }
  return out;
}

export function resolveWordStaticOnly(word: ShellWord, state: ShellState): ResolvedArg {
  let text = "";
  let isStatic = !wordHasUnquotedGlob(word);
  for (const part of word.parts) {
    if (part.kind === "literal") {
      text += part.text;
    } else if (part.kind === "var") {
      const bound = state.vars.get(part.name);
      if (bound !== undefined && bound !== null) {
        text += bound;
      } else {
        isStatic = false;
      }
    } else {
      isStatic = false;
    }
  }
  return { value: isStatic ? text : null, raw: word.raw, isStatic };
}

export function extractStaticEchoOrPrintf(
  cmd: SimpleCommandNode,
  state: ShellState,
): string | null {
  if (cmd.words.length === 0) return null;
  const resolved = cmd.words.map((w) => resolveWordStaticOnly(w, state));
  const head = resolved[0];
  if (!head || !head.isStatic || head.value === null) return null;
  const rest = resolved.slice(1);
  if (head.value === "echo") {
    let i = 0;
    while (
      i < rest.length &&
      (rest[i]?.value === "-n" || rest[i]?.value === "-e" || rest[i]?.value === "-E")
    ) {
      i++;
    }
    const payload = rest.slice(i);
    if (!payload.every((a) => a.isStatic && a.value !== null)) return null;
    return payload.map((a) => a.value ?? "").join(" ");
  }
  if (head.value === "printf") {
    return renderStaticPrintf(rest);
  }
  return null;
}

/** Output of a script that is a single static `echo` or `printf` (`<(echo '...')`), else `null`. */
export function staticOutputOfScript(script: string, state: ShellState): string | null {
  const parsed = parseShell(script);
  if (parsed.opaque) return null;
  const items = parsed.ast.items;
  const only = items.length === 1 ? items[0] : undefined;
  if (!only || only.rest.length > 0 || only.first.commands.length !== 1) return null;
  const cmd = only.first.commands[0];
  return cmd?.type === "simple" ? extractStaticEchoOrPrintf(cmd, state) : null;
}

/**
 * Parse a `${NAME:-word}`, `${NAME-word}`, `${NAME:=word}` or `${NAME=word}` expansion whose
 * default is a literal. Returns `null` for any other `${...}` form.
 */
export function parseParamDefault(
  raw: string,
): { readonly name: string; readonly colon: boolean; readonly word: string } | null {
  const m = /^\$\{([A-Za-z_][A-Za-z0-9_]*|\d)(:?)[-=](.*)\}$/s.exec(raw);
  if (!m) return null;
  let word = m[3] ?? "";
  const quoted = /^(['"])(.*)\1$/s.exec(word);
  if (quoted) word = quoted[2] ?? "";
  if (/[$`\\'"]/.test(word)) return null;
  return { name: m[1] ?? "", colon: m[2] === ":", word };
}

/**
 * The name of a shell that reads its program from stdin among the first commands of a subshell or
 * group used as a pipeline stage (`curl ... | (bash)`, `... | { sh; }`). A shell given `-c` or a
 * script operand (without `-s`) reads its program elsewhere and is not counted.
 */
export function firstStdinShell(body: CommandListNode, state: ShellState): string | null {
  for (const andOr of body.items) {
    for (const pipeline of [andOr.first, ...andOr.rest.map((r) => r.pipeline)]) {
      const cmd = pipeline.commands[0];
      if (!cmd) continue;
      if (cmd.type === "subshell" || cmd.type === "group") {
        const nested = firstStdinShell(cmd.body, state);
        if (nested !== null) return nested;
        continue;
      }
      if (cmd.type !== "simple") continue;
      const unwrapped = unwrapCommand(
        cmd.words.map((w) => resolveWordStaticOnly(w, state)),
        state.cwd,
      );
      const name = unwrapped.cmdName;
      if (name === null) continue;
      if (SHELL_INTERPRETERS.has(name)) {
        const inv = extractShellCScript(name, unwrapped.args);
        if (!inv.found && (inv.operandIndex === -1 || inv.readsStdin)) return name;
      } else if ((name === "source" || name === ".") && isStdinPath(unwrapped.args[0]?.value)) {
        return name;
      }
    }
  }
  return null;
}

/** `unquotedExpansion` for a word with an unquoted variable, parameter or command substitution. */
export function unquotedFlag(word: ShellWord): { readonly unquotedExpansion?: true } {
  const unquoted = word.parts.some((p, k) =>
    p.kind === "var"
      ? word.quoting?.[k] === "u"
      : p.kind !== "literal" && p.kind !== "procsub" && p.unquoted === true,
  );
  return unquoted ? { unquotedExpansion: true } : {};
}
