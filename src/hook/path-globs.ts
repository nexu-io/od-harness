// Can a shell glob name a protected path? (review round 4, B5)
//
// A write, removal or move target with an unquoted glob (`rm -rf .g*`, `> oxlint-suppressions.jso[n]`)
// is compared with the protected patterns by asking whether some path matches both. Shell globs use
// `*`, `?`, `[...]` (and `**` with globstar); protected patterns use `*`, `?` and `**`. A leading `.`
// is matched by `*` here although bash's default skips dot files: `dotglob` and zsh's `GLOB_DOTS`
// turn that off, and the stricter reading only adds denials for globs that name protected paths.
import {
  D_CLASS_ANCESTOR_DIRS,
  D_CLASS_PATTERNS,
  G_CLASS_PATTERNS,
  normalizePath,
} from "./paths.ts";
import type { HookConfig, PathClassification } from "./types.ts";

type Token =
  | { readonly kind: "char"; readonly ch: string }
  | { readonly kind: "any" }
  | { readonly kind: "star" }
  | {
      readonly kind: "set";
      readonly negated: boolean;
      readonly members: string;
      readonly ranges: string;
    };

function tokenize(segment: string, brackets: boolean): Token[] {
  const tokens: Token[] = [];
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i] ?? "";
    if (c === "*") {
      if (tokens.at(-1)?.kind !== "star") tokens.push({ kind: "star" });
      continue;
    }
    if (c === "?") {
      tokens.push({ kind: "any" });
      continue;
    }
    if (c === "[" && brackets) {
      let j = i + 1;
      const negated = segment[j] === "!" || segment[j] === "^";
      if (negated) j++;
      let members = "";
      let ranges = "";
      let first = true;
      while (j < segment.length && (first || segment[j] !== "]")) {
        const m = segment[j] ?? "";
        if (segment[j + 1] === "-" && segment[j + 2] !== undefined && segment[j + 2] !== "]") {
          ranges += `${m}${segment[j + 2] ?? ""}`;
          j += 3;
        } else {
          members += m;
          j++;
        }
        first = false;
      }
      if (j < segment.length) {
        tokens.push({ kind: "set", negated, members, ranges });
        i = j;
        continue;
      }
    }
    tokens.push({ kind: "char", ch: c });
  }
  return tokens;
}

function setHas(set: Extract<Token, { kind: "set" }>, ch: string): boolean {
  let hit = set.members.includes(ch);
  for (let r = 0; !hit && r + 1 < set.ranges.length; r += 2) {
    hit = (set.ranges[r] ?? "") <= ch && ch <= (set.ranges[r + 1] ?? "");
  }
  return hit !== set.negated;
}

/** Some single character is accepted by both tokens (a `*` accepts any). */
function tokensMeet(a: Token, b: Token): boolean {
  if (a.kind === "char" && b.kind === "char") return a.ch === b.ch;
  if (a.kind === "char" && b.kind === "set") return setHas(b, a.ch);
  if (a.kind === "set" && b.kind === "char") return setHas(a, b.ch);
  return true;
}

/** Some file name matches both segment patterns (product of the two automata). */
function segmentsMeet(a: readonly Token[], b: readonly Token[]): boolean {
  const seen = new Set<number>();
  const width = b.length + 1;
  const stack: [number, number][] = [[0, 0]];
  while (stack.length > 0) {
    const [i, j] = stack.pop() ?? [0, 0];
    const key = i * width + j;
    if (seen.has(key)) continue;
    seen.add(key);
    if (i === a.length && j === b.length) return true;
    const ta = a[i];
    const tb = b[j];
    if (ta?.kind === "star") stack.push([i + 1, j]);
    if (tb?.kind === "star") stack.push([i, j + 1]);
    if (ta && tb && tokensMeet(ta, tb)) {
      stack.push([ta.kind === "star" ? i : i + 1, tb.kind === "star" ? j : j + 1]);
    }
  }
  return false;
}

interface PatternSegment {
  readonly tokens: readonly Token[];
  /** `**`: any number of whole segments. */
  readonly deep: boolean;
}

function splitPattern(
  pattern: string,
  caseInsensitive: boolean,
  brackets: boolean,
): PatternSegment[] {
  const norm = normalizePath(pattern).replace(/^\/+/, "").replace(/\/+$/, "");
  const text = caseInsensitive ? norm.toLowerCase() : norm;
  return text.split("/").map((seg) => ({
    tokens: seg === "**" ? [] : tokenize(seg, brackets),
    deep: seg === "**",
  }));
}

/** True when some path matches both the shell glob and the protected pattern. */
export function globMeetsPattern(glob: string, pattern: string, caseInsensitive: boolean): boolean {
  const g = splitPattern(glob, caseInsensitive, true);
  const p = splitPattern(pattern, caseInsensitive, false);
  const memo = new Map<number, boolean>();
  const meet = (i: number, j: number): boolean => {
    const key = i * (p.length + 1) + j;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    const gi = g[i];
    const pj = p[j];
    let result = false;
    if (gi === undefined && pj === undefined) result = true;
    else if (gi?.deep === true) result = meet(i + 1, j) || (pj !== undefined && meet(i, j + 1));
    else if (pj?.deep === true) result = meet(i, j + 1) || (gi !== undefined && meet(i + 1, j));
    else if (gi !== undefined && pj !== undefined) {
      result = segmentsMeet(gi.tokens, pj.tokens) && meet(i + 1, j + 1);
    }
    memo.set(key, result);
    return result;
  };
  return meet(0, 0);
}

/** The protected class a glob target may hit, like `classifyProtectedPath` for a static path. */
export function classifyProtectedGlob(
  relGlob: string,
  config: HookConfig | undefined,
  options: { readonly caseInsensitive: boolean; readonly recursiveRemovalOrMove?: boolean },
): PathClassification {
  const ci = options.caseInsensitive;
  // `node_modules/*` removes the whole of node_modules, which is row 23 like `rm -r node_modules`;
  // only a glob that names the scope (`node_modules/@*`) counts as reaching the harness directory.
  const segments = normalizePath(relGlob).split("/");
  const wholeNodeModules =
    segments.length >= 2 &&
    segments.at(-1) === "*" &&
    globMeetsPattern(segments.slice(0, -1).join("/"), "**/node_modules", ci);
  const ancestors = D_CLASS_ANCESTOR_DIRS.filter(
    (dir) => !(wholeNodeModules && dir === "node_modules/@opendesignai"),
  );
  const dPatterns = [
    ...D_CLASS_PATTERNS,
    ...(config?.denyFiles ?? []),
    ...(options.recursiveRemovalOrMove === true ? ancestors : []),
  ];
  for (const pat of dPatterns) {
    if (globMeetsPattern(relGlob, pat, ci)) {
      return {
        kind: "D",
        pattern: pat,
        reason: `Glob '${relGlob}' can name protected path '${pat}' (D-class).`,
      };
    }
  }
  for (const pat of [...G_CLASS_PATTERNS, ...(config?.gateFiles ?? [])]) {
    if (globMeetsPattern(relGlob, pat, ci)) {
      return {
        kind: "G",
        pattern: pat,
        reason: `Glob '${relGlob}' can name gate file '${pat}' (G-class).`,
      };
    }
  }
  return { kind: "none", pattern: null, reason: null };
}
