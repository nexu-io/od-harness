// Brace expansion (`{a,b}`, `{x..y[..step]}`) on a word's raw text, the first expansion bash and
// zsh perform (review round 4, B5). The expansion works on raw text so that each alternative keeps
// its quotes and is lexed again as a word of its own.
import { lexShell } from "./lexer.ts";
import type { ShellWord } from "./types.ts";

/** Words one brace expression may expand to before the word is treated as opaque. */
export const MAX_BRACE_WORDS = 64;
/** Words longer than this, or with more `{`, are dynamic instead of expanded (bounds the work). */
const MAX_BRACE_TEXT = 16_384;
const MAX_BRACE_OPENERS = 256;

function skipSingle(raw: string, i: number): number {
  const end = raw.indexOf("'", i);
  return end === -1 ? raw.length : end + 1;
}

function skipAnsiC(raw: string, i: number): number {
  let k = i;
  while (k < raw.length && raw[k] !== "'") k += raw[k] === "\\" ? 2 : 1;
  return k + 1;
}

function skipBacktick(raw: string, i: number): number {
  let k = i;
  while (k < raw.length && raw[k] !== "`") k += raw[k] === "\\" ? 2 : 1;
  return k + 1;
}

/** Skip a balanced `(...)` or `{...}` (after the opener), honoring quotes inside. */
function skipBalanced(raw: string, i: number, open: string, close: string): number {
  let depth = 1;
  let k = i;
  while (k < raw.length && depth > 0) {
    const c = raw[k];
    if (c === "\\") k += 2;
    else if (c === "'") k = skipSingle(raw, k + 1);
    else if (c === '"') k = skipDouble(raw, k + 1);
    else if (c === "`") k = skipBacktick(raw, k + 1);
    else {
      if (c === open) depth++;
      else if (c === close) depth--;
      k++;
    }
  }
  return k;
}

function skipDouble(raw: string, i: number): number {
  let k = i;
  while (k < raw.length && raw[k] !== '"') {
    const c = raw[k];
    if (c === "\\") k += 2;
    else if (c === "`") k = skipBacktick(raw, k + 1);
    else if (c === "$" && raw[k + 1] === "(") k = skipBalanced(raw, k + 2, "(", ")");
    else if (c === "$" && raw[k + 1] === "{") k = skipBalanced(raw, k + 2, "{", "}");
    else k++;
  }
  return k + 1;
}

/** Per character of `raw`: true outside quotes, escapes and `$`/backtick expansions. */
function unquotedMask(raw: string): boolean[] {
  const mask: boolean[] = Array.from({ length: raw.length }, () => false);
  let i = 0;
  while (i < raw.length) {
    const c = raw[i];
    const n = raw[i + 1];
    if (c === "\\") i += 2;
    else if (c === "'") i = skipSingle(raw, i + 1);
    else if (c === '"') i = skipDouble(raw, i + 1);
    else if (c === "`") i = skipBacktick(raw, i + 1);
    else if (c === "$" && n === "'") i = skipAnsiC(raw, i + 2);
    else if (c === "$" && n === '"') i = skipDouble(raw, i + 2);
    else if (c === "$" && n === "(") i = skipBalanced(raw, i + 2, "(", ")");
    else if (c === "$" && n === "{") i = skipBalanced(raw, i + 2, "{", "}");
    else if ((c === "<" || c === ">") && n === "(") i = skipBalanced(raw, i + 2, "(", ")");
    else {
      mask[i] = true;
      i++;
    }
  }
  return mask;
}

const NUMERIC_SEQUENCE = /^(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?$/;
const LETTER_SEQUENCE = /^([A-Za-z])\.\.([A-Za-z])(?:\.\.(-?\d+))?$/;

/** The words of a sequence expression `x..y[..step]`, `null` when there are too many, `[]` if none. */
function expandSequence(inner: string): string[] | null {
  const num = NUMERIC_SEQUENCE.exec(inner);
  const letter = num ? null : LETTER_SEQUENCE.exec(inner);
  const m = num ?? letter;
  if (!m) return [];
  const from = num ? Number(m[1]) : (m[1] ?? "a").charCodeAt(0);
  const to = num ? Number(m[2]) : (m[2] ?? "a").charCodeAt(0);
  const step = Math.abs(Number(m[3] ?? "1")) || 1;
  const count = Math.floor(Math.abs(to - from) / step) + 1;
  if (count > MAX_BRACE_WORDS) return null;
  const padded = num !== null && (/^-?0\d/.test(m[1] ?? "") || /^-?0\d/.test(m[2] ?? ""));
  const width = padded ? Math.max((m[1] ?? "").length, (m[2] ?? "").length) : 0;
  const words: string[] = [];
  for (let k = 0; k < count; k++) {
    const v = from + (to >= from ? 1 : -1) * k * step;
    words.push(num ? String(v).padStart(width, "0") : String.fromCharCode(v));
  }
  return words;
}

interface BraceGroup {
  readonly open: number;
  readonly close: number;
  /** Alternatives as raw text (still to be expanded), or `null` when there are too many. */
  readonly alternatives: readonly string[] | null;
}

/** The first brace expression bash would expand: unquoted, not `${`, with a top-level `,` or `..`. */
function findBraceGroup(raw: string): BraceGroup | null {
  const mask = unquotedMask(raw);
  for (let i = 0; i < raw.length; i++) {
    if (!mask[i] || raw[i] !== "{") continue;
    let depth = 0;
    const commas: number[] = [];
    let close = -1;
    for (let j = i; j < raw.length; j++) {
      if (!mask[j]) continue;
      const c = raw[j];
      if (c === "{") depth++;
      else if (c === "}" && --depth === 0) {
        close = j;
        break;
      } else if (c === "," && depth === 1) commas.push(j);
    }
    if (close === -1) continue;
    if (commas.length > 0) {
      const bounds = [i, ...commas, close];
      const alternatives = bounds.slice(1).map((end, k) => raw.slice((bounds[k] ?? i) + 1, end));
      return { open: i, close, alternatives };
    }
    const inner = raw.slice(i + 1, close);
    const innerUnquoted = mask.slice(i + 1, close).every(Boolean);
    const sequence = innerUnquoted ? expandSequence(inner) : [];
    if (sequence === null || sequence.length > 0) {
      return { open: i, close, alternatives: sequence };
    }
  }
  return null;
}

/**
 * Expand the brace expressions of a word's raw text into raw words, left to right as bash does.
 * Returns `[raw]` when nothing expands and `null` past `MAX_BRACE_WORDS` words. Unquoted empty
 * results (`{main,}`) are dropped.
 */
function expandBraces(raw: string): string[] | null {
  const words = expandRaw(raw);
  if (words === null) return null;
  return words.length === 1 ? words : words.filter((w) => w !== "");
}

function expandRaw(raw: string): string[] | null {
  let words = [""];
  let rest = raw;
  while (rest.includes("{")) {
    const group = findBraceGroup(rest);
    if (group === null) break;
    if (group.alternatives === null) return null;
    const pre = rest.slice(0, group.open);
    const alternatives: string[] = [];
    for (const alternative of group.alternatives) {
      const expanded = expandRaw(alternative);
      if (expanded === null) return null;
      alternatives.push(...expanded);
    }
    if (words.length * alternatives.length > MAX_BRACE_WORDS) return null;
    words = words.flatMap((w) => alternatives.map((a) => `${w}${pre}${a}`));
    rest = rest.slice(group.close + 1);
  }
  return words.map((w) => `${w}${rest}`);
}

/** `raw` with each expandable brace expression replaced by `*` (the word past the limit). */
function braceGroupsAsWildcards(raw: string): string {
  let text = raw;
  for (let guard = 0; guard < raw.length; guard++) {
    const group = findBraceGroup(text);
    if (group === null) break;
    // Adjacent groups become one `*`: `**` would read as globstar.
    const star = text[group.open - 1] === "*" ? "" : "*";
    text = `${text.slice(0, group.open)}${star}${text.slice(group.close + 1)}`;
  }
  return text;
}

/** Lex one expanded alternative; text that does not lex as a single word stays a literal. */
function lexWord(raw: string): ShellWord {
  const tokens = lexShell(raw).tokens.filter((t) => t.kind !== "eof");
  const only = tokens.length === 1 ? tokens[0] : undefined;
  if (only?.kind === "word" && only.word) return only.word;
  return { raw, parts: [{ kind: "literal", text: raw }], quoted: true };
}

/**
 * The words `word` becomes after brace expansion. Past `MAX_BRACE_WORDS` the word stays one word
 * with each brace expression read as `*`, and `overflow` is set.
 */
export function braceExpandWord(word: ShellWord): {
  readonly words: readonly ShellWord[];
  readonly overflow: boolean;
} {
  if (!word.raw.includes("{")) return { words: [word], overflow: false };
  if (word.raw.length > MAX_BRACE_TEXT || word.raw.split("{").length > MAX_BRACE_OPENERS) {
    // Too large to expand: the word may be anything, so it is read as `*`.
    return { words: [lexWord("*")], overflow: true };
  }
  const expanded = expandBraces(word.raw);
  if (expanded === null)
    return { words: [lexWord(braceGroupsAsWildcards(word.raw))], overflow: true };
  if (expanded.length === 1 && expanded[0] === word.raw) return { words: [word], overflow: false };
  return { words: expanded.map(lexWord), overflow: false };
}
