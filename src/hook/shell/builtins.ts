// Shell builtins that change the walker's state: `cd`, `set`, `read`, `export`/`declare`/`typeset`
// and `alias` (Plan 2.1.6).
import { joinPaths } from "../paths.ts";
import { bindPositional, type ShellState } from "./expand-helpers.ts";
import type { AnalyzedEnvAssignment, OpaqueSegment, ResolvedArg } from "./types.ts";

/** Sinks of the walker a builtin reports to, and how it walks an alias body. */
export interface BuiltinContext {
  readonly envAssignments: AnalyzedEnvAssignment[];
  readonly opaqueSegments: OpaqueSegment[];
  readonly walkAlias: (body: string, state: ShellState, rawCommand: string) => void;
}

/** Apply a state-changing builtin; true when the command needs no further analysis. */
export function updateStateForBuiltin(
  ctx: BuiltinContext,
  cmdName: string,
  cmdArgs: readonly ResolvedArg[],
  state: ShellState,
  rawCommand: string,
): boolean {
  if (cmdName === "cd" || cmdName === "pushd") {
    const target = cmdArgs.find((a) => a.value !== "--" && a.value !== "-L" && a.value !== "-P");
    if (!target) {
      state.cwdUnknown = true;
    } else if (target.isStatic && target.value !== null && target.value !== "-") {
      if (!state.cwdUnknown || target.value.startsWith("/")) {
        state.cwd = joinPaths(state.cwd, target.value);
        state.cwdUnknown = false;
      }
    } else {
      state.cwdUnknown = true;
    }
    return true;
  }

  if (cmdName === "set") {
    for (let index = 0; index < cmdArgs.length; index++) {
      const flag = cmdArgs[index]?.value;
      if (!flag || !/^[-+][a-zA-Z]+$/.test(flag)) break;
      const named = flag.endsWith("o") ? cmdArgs[++index]?.value : undefined;
      if (flag.includes("a") || named === "allexport") state.exportAll = flag.startsWith("-");
    }
    // `set -- a b c` (or `set a b c`) replaces the positional parameters `"$@"`.
    const dashDash = cmdArgs.findIndex((a) => a.value === "--");
    const first = cmdArgs[0]?.value;
    const params =
      dashDash !== -1
        ? cmdArgs.slice(dashDash + 1)
        : first !== undefined && first !== null && !/^[-+]/.test(first)
          ? cmdArgs
          : null;
    if (params !== null) {
      const zero = state.vars.get("0");
      bindPositional(state, [
        { value: zero ?? null, raw: "$0", isStatic: zero != null },
        ...params,
      ]);
      if (zero === undefined) state.vars.delete("0");
    }
    return true;
  }

  if (cmdName === "read") {
    for (const a of cmdArgs) {
      if (a.value === null || a.value.startsWith("-")) continue;
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(a.value)) continue;
      state.vars.set(a.value, null);
      state.varSources.set(a.value, rawCommand);
    }
    return false;
  }

  if (cmdName === "export" || cmdName === "declare" || cmdName === "typeset") {
    const isExportBuiltin =
      cmdName === "export" || cmdArgs.some((a) => a.value !== null && /^-[a-zA-Z]*x/.test(a.value));
    // `export -n NAME` removes the export attribute.
    const unexport = cmdName === "export" && cmdArgs.some((a) => a.value === "-n");
    const source = cmdName === "export" ? "export" : "declare";
    for (const a of cmdArgs) {
      if (a.value?.startsWith("-")) continue;
      const text = a.value ?? a.raw;
      const eq = text.indexOf("=");
      if (eq > 0) {
        const name = text.slice(0, eq);
        const val = a.isStatic && a.value !== null ? a.value.slice(eq + 1) : null;
        state.vars.set(name, val);
        if (val === null) state.varSources.set(name, a.raw);
        else state.varSources.delete(name);
        if (unexport) state.env.delete(name);
        else if (isExportBuiltin) {
          ctx.envAssignments.push({ name, value: val, raw: a.raw, source });
          state.env.set(name, val);
        }
      } else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(text)) {
        if (unexport) state.env.delete(text);
        else if (isExportBuiltin) {
          const value = state.vars.get(text) ?? null;
          ctx.envAssignments.push({ name: text, value, raw: a.raw, source });
          state.env.set(text, value);
        }
      }
    }
    return true;
  }

  if (cmdName === "unset") {
    if (cmdArgs.some((a) => a.value === "-f")) return true;
    for (const a of cmdArgs) {
      if (a.value === null || a.value.startsWith("-")) continue;
      state.vars.delete(a.value);
      state.varSources.delete(a.value);
      state.env.delete(a.value);
    }
    return true;
  }

  if (cmdName === "alias") {
    for (const a of cmdArgs) {
      if (a.value?.startsWith("-")) continue;
      if (a.isStatic && a.value !== null) {
        const eq = a.value.indexOf("=");
        if (eq > 0) {
          const aliasName = a.value.slice(0, eq);
          const aliasVal = a.value.slice(eq + 1);
          state.aliases.set(aliasName, aliasVal);
          // Conservatively inspect the alias body right away (Plan 2.1.6)
          ctx.walkAlias(aliasVal, state, rawCommand);
        }
      } else {
        ctx.opaqueSegments.push({ raw: rawCommand, reason: "dynamic alias definition" });
      }
    }
    return true;
  }
  return false;
}
