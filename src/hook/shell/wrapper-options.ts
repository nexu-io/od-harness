// Option skipping shared by the wrapper stripper and the package-runner wrappers (Plan 2.1.6).
import type { ResolvedArg, WrapperCollector, WrapperStep } from "./types.ts";

/** A wrapper option whose value is a shell script the wrapper runs (`-c`, `--call`). */
export interface ScriptOption {
  readonly isScriptFlag: (value: string | null | undefined) => boolean;
  readonly sink: WrapperCollector;
}

/** Record the argument at `index` as a nested script; nothing is left of the wrapper's arguments. */
export function consumeScript(
  rest: readonly ResolvedArg[],
  index: number,
  sink: WrapperCollector,
): WrapperStep {
  const s = rest[index];
  sink.nestedScripts.push({ script: s?.isStatic ? s.value : null, raw: s?.raw ?? "" });
  return { nextIndex: rest.length };
}

/**
 * Skip a wrapper's leading options: the step points at the first operand, or just past `--`. An
 * option in `valueFlags` also takes the next argument, and a script option ends the scan.
 */
export function skipOptions(
  rest: readonly ResolvedArg[],
  valueFlags: ReadonlySet<string>,
  script?: ScriptOption,
): WrapperStep {
  let i = 0;
  while (i < rest.length) {
    const v = rest[i]?.value;
    if (v === "--") {
      i++;
      break;
    }
    if (script?.isScriptFlag(v)) return consumeScript(rest, i + 1, script.sink);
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
