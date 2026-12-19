// pflag option reading for the `gh` policy evaluator (src/hook/rules/gh.ts).
import type { ResolvedArg } from "../shell/types.ts";

const FALSE_BOOL_VALUES: ReadonlySet<string> = new Set(["false", "f", "0"]);

// The shell resolver coalesces adjacent literal pieces, even across quotes. An unknown
// suffix makes the whole value null, but the literal option name remains usable.
export function literalPrefix(arg: ResolvedArg | undefined): string {
  return arg?.value ?? arg?.segments?.[0] ?? "";
}

export interface BoolFlag {
  long: string;
  /** Short form such as "-a". */
  short?: string;
  /** Short boolean letters of the command, which may share a cluster with `short`. */
  bools?: string;
  /** Options of the command that take a value; their values are never read as flags. */
  values: ReadonlySet<string>;
}

// -b"$B" or --body"$B": a value option whose dynamic suffix may be its value, or empty
// so that the option takes the next word.
function ambiguousValue(prefix: string, flag: BoolFlag): boolean {
  if (flag.values.has(prefix)) return prefix.startsWith("--") || prefix.length === 2;
  const cluster = /^-([A-Za-z]*)([A-Za-z])$/.exec(prefix);
  return (
    cluster !== null &&
    flag.values.has(`-${cluster[2]}`) &&
    [...(cluster[1] ?? "")].every((c) => flag.bools?.includes(c))
  );
}

// pflag: -ca sets -c and -a; a value-taking letter ends the cluster (-cbapproved is a body,
// -cb takes the next word); -a=false and -ca=false read the value after "=".
function readCluster(prefix: string, dynamic: boolean, flag: BoolFlag): "set" | "value" | null {
  const letter = flag.short?.[1];
  for (let i = 1; i < prefix.length; i++) {
    const c = prefix[i] ?? "";
    if (c === letter) {
      if (prefix[i + 1] !== "=" || dynamic) return "set";
      return FALSE_BOOL_VALUES.has(prefix.slice(i + 2).toLowerCase()) ? null : "set";
    }
    if (flag.bools?.includes(c)) continue;
    return flag.values.has(`-${c}`) && i === prefix.length - 1 && !dynamic ? "value" : null;
  }
  // -c"$X" or -"$X" may expand to -ca or -a.
  return dynamic && letter !== undefined ? "set" : null;
}

// After an ambiguous value option it is unknown which later words are values and whether
// a "--" ends the options, so every later word is read as a possible flag (fail-safe).
export function hasBoolFlag(args: readonly ResolvedArg[], flag: BoolFlag): boolean {
  let uncertain = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg) continue;
    const prefix = literalPrefix(arg);
    const dynamic = arg.value === null;
    if (arg.value === "--") {
      if (uncertain) continue;
      return false;
    }
    if (dynamic && ambiguousValue(prefix, flag)) {
      uncertain = true;
    } else if (arg.value !== null && flag.values.has(arg.value)) {
      if (!uncertain) i++;
    } else if (prefix.startsWith("--")) {
      if (arg.value === flag.long) return true;
      // --admin"$X" and even --ad"$X" may expand to --admin or --admin=true.
      if (dynamic && !prefix.includes("=") && flag.long.startsWith(prefix)) return true;
      if (
        prefix.startsWith(`${flag.long}=`) &&
        (dynamic || !FALSE_BOOL_VALUES.has(prefix.slice(flag.long.length + 1).toLowerCase()))
      )
        return true;
    } else if (prefix.startsWith("-")) {
      const cluster = readCluster(prefix, dynamic, flag);
      if (cluster === "set") return true;
      if (cluster === "value" && !uncertain) i++;
    }
  }
  return false;
}

export interface ReadOption {
  flag: string;
  /** Index of the word holding the value. */
  last: number;
  value: string | null;
  prefix: string;
}

// A bare static flag consumes the next word, as does a pflag cluster ending in one
// (-iX DELETE, with -i in `bools`).
export function readOption(
  args: readonly ResolvedArg[],
  index: number,
  flags: ReadonlySet<string>,
  bools = "",
): ReadOption | null {
  const arg = args[index];
  const prefix = literalPrefix(arg);
  if (!arg || !prefix.startsWith("-")) return null;
  let end = 1;
  if (prefix.startsWith("--")) {
    const eq = prefix.indexOf("=");
    end = eq < 0 ? prefix.length : eq;
  } else {
    while (end < prefix.length && bools.includes(prefix[end] ?? "")) end++;
    end++;
  }
  const flag = prefix.startsWith("--") ? prefix.slice(0, end) : `-${prefix[end - 1] ?? ""}`;
  if (!flags.has(flag)) return null;

  const detached = arg.value?.length === end;
  const last = detached ? index + 1 : index;
  const operand = args[last];
  const offset = detached ? 0 : prefix[end] === "=" ? end + 1 : end;
  return {
    flag,
    last,
    value: operand?.value?.slice(offset) ?? null,
    prefix: literalPrefix(operand).slice(offset),
  };
}
