// Lexer helper utilities: ANSI-C escapes and embedded command-substitution scanning (Plan 2.1.6).
import type { WordPart } from "./types.ts";

export function decodeAnsiCEscape(input: string, idx: number): { char: string; next: number } {
  const ch = input[idx] ?? "";
  switch (ch) {
    case "a":
      return { char: "\x07", next: idx + 1 };
    case "b":
      return { char: "\b", next: idx + 1 };
    case "e":
    case "E":
      return { char: "\x1b", next: idx + 1 };
    case "f":
      return { char: "\f", next: idx + 1 };
    case "n":
      return { char: "\n", next: idx + 1 };
    case "r":
      return { char: "\r", next: idx + 1 };
    case "t":
      return { char: "\t", next: idx + 1 };
    case "v":
      return { char: "\v", next: idx + 1 };
    case "\\":
      return { char: "\\", next: idx + 1 };
    case "'":
      return { char: "'", next: idx + 1 };
    case '"':
      return { char: '"', next: idx + 1 };
    case "?":
      return { char: "?", next: idx + 1 };
    case "x": {
      const hex = input.slice(idx + 1, idx + 3).match(/^[0-9a-fA-F]{1,2}/)?.[0];
      if (!hex) return { char: "\\x", next: idx + 1 };
      return { char: String.fromCodePoint(Number.parseInt(hex, 16)), next: idx + 1 + hex.length };
    }
    case "u": {
      const hex = input.slice(idx + 1, idx + 5).match(/^[0-9a-fA-F]{1,4}/)?.[0];
      if (!hex) return { char: "\\u", next: idx + 1 };
      return { char: String.fromCodePoint(Number.parseInt(hex, 16)), next: idx + 1 + hex.length };
    }
    case "U": {
      const hex = input.slice(idx + 1, idx + 9).match(/^[0-9a-fA-F]{1,8}/)?.[0];
      if (!hex) return { char: "\\U", next: idx + 1 };
      const cp = Number.parseInt(hex, 16);
      const safe = cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
      return { char: safe, next: idx + 1 + hex.length };
    }
    case "c": {
      const ctrl = input[idx + 1];
      if (!ctrl) return { char: "\\c", next: idx + 1 };
      return {
        char: String.fromCharCode(ctrl.toUpperCase().charCodeAt(0) & 0x1f),
        next: idx + 2,
      };
    }
    default: {
      if (ch >= "0" && ch <= "7") {
        const oct = input.slice(idx, idx + 3).match(/^[0-7]{1,3}/)?.[0] ?? ch;
        return {
          char: String.fromCharCode(Number.parseInt(oct, 8) & 0xff),
          next: idx + oct.length,
        };
      }
      return { char: `\\${ch}`, next: idx + 1 };
    }
  }
}

/**
 * Scan an arbitrary shell fragment (such as `${...}`, `$((...))`, or an unquoted here-doc body)
 * for embedded `$(...)` and unescaped backtick command substitutions.
 */
export function scanEmbeddedCmdSubs(
  text: string,
  inDoubleQuotes = false,
): { readonly script: string; readonly raw: string }[] {
  const found: { script: string; raw: string }[] = [];
  let j = 0;
  const len = text.length;

  while (j < len) {
    const ch = text[j] ?? "";
    if (ch === "\\" && j + 1 < len) {
      j += 2;
      continue;
    }

    if (ch === "$" && text[j + 1] === "(" && text[j + 2] !== "(") {
      let depth = 1;
      let k = j + 2;
      let inSingle = false;
      let inDouble = false;
      while (k < len && depth > 0) {
        const c = text[k] ?? "";
        if (inSingle) {
          if (c === "'") inSingle = false;
          k++;
          continue;
        }
        if (c === "\\" && k + 1 < len) {
          k += 2;
          continue;
        }
        if (inDouble) {
          if (c === '"') inDouble = false;
          k++;
          continue;
        }
        if (c === "'") inSingle = true;
        else if (c === '"') inDouble = true;
        else if (c === "(") depth++;
        else if (c === ")") depth--;
        k++;
      }
      if (depth === 0) {
        const inner = text.slice(j + 2, k - 1);
        found.push({ script: inner, raw: text.slice(j, k) });
        j = k;
        continue;
      }
    }

    if (ch === "`") {
      const start = j;
      let k = j + 1;
      let script = "";
      let closed = false;
      while (k < len) {
        const c = text[k] ?? "";
        if (c === "`") {
          closed = true;
          k++;
          break;
        }
        if (c === "\\" && k + 1 < len) {
          const nx = text[k + 1] ?? "";
          if (nx === "$" || nx === "`" || nx === "\\" || (inDoubleQuotes && nx === '"')) {
            script += nx;
            k += 2;
            continue;
          }
          if (nx === "\n") {
            k += 2;
            continue;
          }
        }
        script += c;
        k++;
      }
      if (closed) {
        found.push({ script, raw: text.slice(start, k) });
        j = k;
        continue;
      }
    }

    j++;
  }

  return found;
}

export function collectNestedCmdSubs(
  expr: string,
  parts: WordPart[],
  inDoubleQuotes = false,
): void {
  for (const sub of scanEmbeddedCmdSubs(expr, inDoubleQuotes)) {
    parts.push({ kind: "cmdsub", script: sub.script, raw: sub.raw });
  }
}
