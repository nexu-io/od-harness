// `find`: `-exec`/`-execdir`/`-ok`/`-okdir` subcommands and `-delete` (Plan 2.1.6, review I1/I2).
//
// `find` substitutes the matched path for `{}`. The analyzer cannot list matches, so it substitutes
// the paths it can name statically:
// - each starting point, when `-maxdepth 0` is given or the expression has no filtering test
//   (then the starting point itself matches: `find node_modules -exec rm -rf {} +`);
// - `<start>/<name>` for every literal (glob-free) `-name`/`-iname` value, and every literal
//   `-path`/`-ipath`/`-wholename` value (`find . -name .git -exec rm -rf {} +`).
// `-delete` is analyzed as `rm -rf` of the same paths. Glob patterns name nothing statically, so
// `find . -name '*.log' -delete` stays allowed.
import { joinPaths } from "../paths.ts";
import type { ResolvedArg, WrapperCollector } from "./types.ts";

const EXEC_ACTIONS: ReadonlySet<string> = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
const NAME_TESTS: ReadonlySet<string> = new Set(["-name", "-iname"]);
const PATH_TESTS: ReadonlySet<string> = new Set(["-path", "-ipath", "-wholename", "-iwholename"]);
/** Expression tokens that neither filter nor act on matches (traversal options and output). */
const NEUTRAL_TOKENS: ReadonlySet<string> = new Set([
  "-depth",
  "-d",
  "-xdev",
  "-x",
  "-mount",
  "-follow",
  "-noleaf",
  "-ignore_readdir_race",
  "-print",
  "-print0",
  "-ls",
  "-delete",
  "-H",
  "-L",
  "-P",
  "-E",
  "-X",
  "-s",
]);
const NEUTRAL_VALUE_TOKENS: ReadonlySet<string> = new Set(["-maxdepth", "-mindepth", "-fprint"]);

const MAX_NAME_CANDIDATES = 4096;

function isGlob(text: string): boolean {
  return /[*?[\]]/.test(text);
}

function staticArg(value: string): ResolvedArg {
  return { value, raw: value, isStatic: true };
}

interface FindExpression {
  readonly startPoints: readonly ResolvedArg[];
  readonly candidates: readonly string[];
  readonly execs: readonly (readonly ResolvedArg[])[];
  readonly deletes: boolean;
}

function parseFindExpression(rest: readonly ResolvedArg[]): FindExpression {
  const startPoints: ResolvedArg[] = [];
  let j = 0;
  while (j < rest.length) {
    const v = rest[j]?.value;
    if (v !== null && v !== undefined && /^-[HLPEXsdx]+$/.test(v) && startPoints.length === 0) {
      j++;
      continue;
    }
    if (v !== null && v !== undefined && (v.startsWith("-") || v === "(" || v === "!")) break;
    const a = rest[j];
    if (a) startPoints.push(a);
    j++;
  }

  const names: string[] = [];
  const paths: string[] = [];
  const execs: ResolvedArg[][] = [];
  let deletes = false;
  let maxDepthZero = false;
  let minDepthPositive = false;
  let filtered = false;
  while (j < rest.length) {
    const v = rest[j]?.value ?? null;
    if (v !== null && EXEC_ACTIONS.has(v)) {
      j++;
      const sub: ResolvedArg[] = [];
      while (j < rest.length) {
        const cur = rest[j];
        if (!cur || cur.value === ";" || cur.value === "+") break;
        sub.push(cur);
        j++;
      }
      j++;
      if (sub.length > 0) execs.push(sub);
      continue;
    }
    if (v === "-delete") deletes = true;
    if (v === "-maxdepth") maxDepthZero = rest[j + 1]?.value === "0";
    if (v === "-mindepth") minDepthPositive = (rest[j + 1]?.value ?? "1") !== "0";
    if (v !== null && (NAME_TESTS.has(v) || PATH_TESTS.has(v))) {
      const pattern = rest[j + 1]?.value;
      if (pattern !== null && pattern !== undefined && !isGlob(pattern)) {
        (NAME_TESTS.has(v) ? names : paths).push(pattern);
      }
      filtered = true;
      j += 2;
      continue;
    }
    if (v !== null && NEUTRAL_VALUE_TOKENS.has(v)) {
      j += 2;
      continue;
    }
    if (v === null || !NEUTRAL_TOKENS.has(v)) filtered = true;
    j++;
  }

  const candidates: string[] = [];
  const starts = [
    ...new Set(
      (startPoints.length > 0 ? startPoints : [staticArg(".")]).flatMap((a) =>
        a.isStatic && a.value !== null ? [a.value] : [],
      ),
    ),
  ];
  const uniqueNames = [...new Set(names)];
  // Too many start x name pairs to list: judge the starting points themselves, strictly.
  const overflow = starts.length * uniqueNames.length > MAX_NAME_CANDIDATES;
  for (const start of starts) {
    if (overflow || maxDepthZero || (!filtered && !minDepthPositive)) candidates.push(start);
    if (overflow) continue;
    for (const n of uniqueNames) candidates.push(joinPaths(start, n));
  }
  for (const p of paths) candidates.push(p);
  return { startPoints, candidates, execs, deletes };
}

/** Candidates substituted one by one when `{}` sits inside a larger word (`{}.bak`). */
const MAX_EMBEDDED_SUBSTITUTIONS = 64;

/**
 * Collect `find` subcommands as extra commands; `find` itself is not a wrapper. A word that is
 * exactly `{}` expands to every candidate in one command, as `-exec ... {} +` batches paths, which
 * keeps the work linear in the size of the command.
 */
export function collectFindCommands(rest: readonly ResolvedArg[], sink: WrapperCollector): void {
  const expr = parseFindExpression(rest);
  const candidates = [...new Set(expr.candidates)];
  for (const sub of expr.execs) {
    const hasPlaceholder = sub.some((a) => a.value !== null && a.value.includes("{}"));
    if (!hasPlaceholder || candidates.length === 0) {
      sink.extraCommands.push({ args: sub, raw: sub.map((a) => a.raw).join(" ") });
      continue;
    }
    const batched = sub.flatMap((a) => (a.value === "{}" ? candidates.map(staticArg) : [a]));
    const embedded = sub.some(
      (a) => a.value !== null && a.value !== "{}" && a.value.includes("{}"),
    );
    if (!embedded) {
      sink.extraCommands.push({ args: batched, raw: sub.map((a) => a.raw).join(" ") });
      continue;
    }
    for (const candidate of candidates.slice(0, MAX_EMBEDDED_SUBSTITUTIONS)) {
      const args = batched.map((a) =>
        a.isStatic && a.value !== null && a.value.includes("{}")
          ? staticArg(a.value.replaceAll("{}", candidate))
          : a,
      );
      sink.extraCommands.push({ args, raw: sub.map((a) => a.raw).join(" ") });
    }
  }
  if (expr.deletes && candidates.length > 0) {
    const args = [staticArg("rm"), staticArg("-rf"), ...candidates.map(staticArg)];
    sink.extraCommands.push({ args, raw: "find ... -delete" });
  }
}
