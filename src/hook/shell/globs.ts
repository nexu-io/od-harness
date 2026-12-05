// Pathname expansion (`*`, `?`, `[...]`) in shell words (Plan 2.1.6, review round 4, B5).
//
// A word with an unquoted glob is not static: what it expands to depends on the files present.
// The analyzer keeps its pattern instead, with quoted characters written as one-character bracket
// expressions (`'*'` becomes `[*]`), so write targets can be compared with protected paths.
import type { ShellWord } from "./types.ts";

/** Glob text that matches `text` literally. */
function escapeGlobText(text: string): string {
  return text.replace(/[*?[\]]/g, (c) => `[${c}]`);
}

const BRACKET = /\[[!^]?(?:\][^\]]*|[^\]]+)\]/;

/** True when unquoted text contains a glob: `*`, `?`, or a bracket expression such as `[t]`. */
export function hasGlobSyntax(text: string): boolean {
  return text.includes("*") || text.includes("?") || BRACKET.test(text);
}

/** Collects a word's glob pattern while its parts are resolved (`quoting` as in `ShellWord`). */
export interface GlobCollector {
  /** Text from a literal or variable part, with its per-character quoting (`u` / `q`). */
  add(text: string, quoting: string): void;
  /** A part whose value is unknown (`$(...)`, unset variable). */
  dynamic(): void;
  /** The pattern and static/dynamic segments, or `null` when the word has no unquoted glob. */
  finish(): { readonly pattern: string | null; readonly segments: (string | null)[] } | null;
}

export function createGlobCollector(): GlobCollector {
  let pattern: string | null = "";
  let active = "";
  const segments: (string | null)[] = [];
  let inBracket = false;
  const pushChar = (ch: string, isGlob: boolean): void => {
    const last = segments.length - 1;
    if (isGlob) {
      if (last < 0 || segments[last] !== null) segments.push(null);
    } else if (last >= 0 && segments[last] !== null) {
      segments[last] = `${segments[last] ?? ""}${ch}`;
    } else {
      segments.push(ch);
    }
  };
  return {
    add(text, quoting) {
      for (let i = 0; i < text.length; i++) {
        const ch = text[i] ?? "";
        const unquoted = (quoting[i] ?? quoting[0]) === "u";
        if (unquoted) active += ch;
        if (pattern !== null) pattern += unquoted ? ch : escapeGlobText(ch);
        const meta = unquoted && (inBracket || ch === "*" || ch === "?" || ch === "[");
        if (unquoted && ch === "[") inBracket = true;
        else if (unquoted && ch === "]") inBracket = false;
        pushChar(ch, meta);
      }
    },
    dynamic() {
      pattern = null;
      active += "\0";
      if (segments.at(-1) !== null) segments.push(null);
    },
    finish() {
      if (!hasGlobSyntax(active)) return null;
      return { pattern, segments };
    },
  };
}

/** True when the literal text of `word` has an unquoted glob (variables are not looked at). */
export function wordHasUnquotedGlob(word: ShellWord): boolean {
  if (word.quoting === undefined) return false;
  let active = "";
  word.parts.forEach((part, k) => {
    if (part.kind !== "literal") return;
    const mask = word.quoting?.[k] ?? "";
    for (let i = 0; i < part.text.length; i++) if (mask[i] === "u") active += part.text[i];
  });
  return hasGlobSyntax(active);
}
