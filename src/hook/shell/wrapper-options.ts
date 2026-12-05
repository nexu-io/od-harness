// Option skipping shared by the wrapper stripper and the package-runner wrappers (Plan 2.1.6).
import { resolveLongOption } from "./options.ts";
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

/** How a wrapper spells its options, taken from the tool's manual (GNU and BSD forms together). */
export interface OptionSpec {
  /** Short letters that take a value, attached (`-n5`, `-oL`) or as the next argument (`-n 5`). */
  readonly shortValue?: string;
  readonly shortOptional?: string;
  /** Long options that take a value (`--user root`, `--user=root`), matched by unambiguous prefix. */
  readonly longValue?: readonly string[];
  /** Long options without a value, listed so that a prefix resolves to the option the tool picks. */
  readonly longFlag?: readonly string[];
  /** Legacy numeric options such as `nice -5` / `nice --5`. */
  readonly numeric?: boolean;
}

export interface ScannedOptions extends WrapperStep {
  /** Short option letters that were given (`-is` gives `i` and `s`). */
  readonly letters: ReadonlySet<string>;
  /** Long options that were given, resolved to their full names. */
  readonly longs: ReadonlySet<string>;
}

/**
 * Skip a wrapper's options the way getopt / getopt_long read them: short clusters where a
 * value-taking letter ends the cluster (`-cla name`, `-n5`), long options and their unambiguous
 * prefixes with `=value` or a separate value (`--sig KILL`), and `--`. The step points at the first
 * operand. A script option (`flock -c`) ends the scan and records the script.
 */
export function scanOptions(
  rest: readonly ResolvedArg[],
  spec: OptionSpec,
  script?: ScriptOption,
): ScannedOptions {
  const letters = new Set<string>();
  const longs = new Set<string>();
  const longValue = spec.longValue ?? [];
  const longNames = [...longValue, ...(spec.longFlag ?? [])];
  let i = 0;
  while (i < rest.length) {
    const v = rest[i]?.value;
    if (v === null || v === undefined) break;
    if (v === "--") {
      i++;
      break;
    }
    if (script?.isScriptFlag(v)) {
      return { ...consumeScript(rest, i + 1, script.sink), letters, longs };
    }
    if (!v.startsWith("-") || v === "-") break;
    if (spec.numeric === true && /^--?\d+$/.test(v)) {
      i++;
      continue;
    }
    if (v.startsWith("--")) {
      const option = resolveLongOption(v, longNames);
      if (option !== null) longs.add(option);
      const takesValue = option !== null && longValue.includes(option) && !v.includes("=");
      i += takesValue ? 2 : 1;
      continue;
    }
    let valueInNext = false;
    for (let c = 1; c < v.length; c++) {
      const ch = v[c] ?? "";
      letters.add(ch);
      if (spec.shortOptional?.includes(ch)) break;
      if (spec.shortValue?.includes(ch)) {
        valueInNext = c === v.length - 1;
        break;
      }
    }
    i += valueInNext ? 2 : 1;
  }
  return { nextIndex: i, letters, longs };
}
