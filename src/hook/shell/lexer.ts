// Zero-dependency POSIX sh lexer (Plan 2.1.6).
// Supports single/double quotes, ANSI-C $'...', backslash escapes, comments, operators,
// redirections, here-docs (<<, <<-), here-strings (<<<), $(...), backticks, $((...)),
// ${...}, and process substitutions <(...), >(...).
import type { RedirectOp, ShellWord, WordPart } from "./types.ts";

type TokenKind = "word" | "op" | "redir" | "newline" | "eof";

export interface LexToken {
  readonly kind: TokenKind;
  readonly value: string;
  readonly word?: ShellWord;
  readonly fd?: number | null;
  readonly redirOp?: RedirectOp;
  heredocBody?: string;
}

export interface LexResult {
  readonly tokens: readonly LexToken[];
  readonly opaque: boolean;
  readonly error: string | null;
}

interface PendingHeredoc {
  readonly token: LexToken;
  readonly delimiter: string;
  readonly stripTabs: boolean;
}

const META_CHARS = new Set([" ", "\t", "\n", "|", "&", ";", "(", ")", "<", ">"]);

function isAsciiDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function isIdentStart(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_";
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || isAsciiDigit(ch);
}

function decodeAnsiCEscape(input: string, idx: number): { char: string; next: number } {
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
      return { char: String.fromCharCode(ctrl.toUpperCase().charCodeAt(0) & 0x1f), next: idx + 2 };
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

function appendLiteral(parts: WordPart[], text: string): void {
  if (text === "") return;
  const last = parts[parts.length - 1];
  if (last && last.kind === "literal") {
    parts[parts.length - 1] = { kind: "literal", text: last.text + text };
  } else {
    parts.push({ kind: "literal", text });
  }
}

export function lexShell(rawInput: string): LexResult {
  const input = rawInput.replaceAll("\r\n", "\n");
  const len = input.length;
  let pos = 0;
  let opaque = false;
  let error: string | null = null;
  const tokens: LexToken[] = [];
  const pendingHeredocs: PendingHeredoc[] = [];

  function markOpaque(msg: string): void {
    opaque = true;
    if (error === null) error = msg;
  }

  /** Scan balanced paren expression starting right after the opening `(`. */
  function scanBalancedParen(start: number): { content: string; next: number } | null {
    let i = start;
    let depth = 1;
    let inSingle = false;
    let inDouble = false;
    let inBacktick = false;

    while (i < len) {
      const ch = input[i] ?? "";
      if (inSingle) {
        if (ch === "'") inSingle = false;
        i++;
        continue;
      }
      if (inBacktick) {
        if (ch === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (ch === "`") inBacktick = false;
        i++;
        continue;
      }
      if (inDouble) {
        if (ch === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (ch === '"') {
          inDouble = false;
          i++;
          continue;
        }
        if (ch === "$" && input[i + 1] === "(") {
          const nested = scanBalancedParen(i + 2);
          if (!nested) return null;
          i = nested.next;
          continue;
        }
        if (ch === "`") {
          inBacktick = true;
          i++;
          continue;
        }
        i++;
        continue;
      }

      if (ch === "\\" && i + 1 < len) {
        i += 2;
        continue;
      }
      if (ch === "'") {
        inSingle = true;
        i++;
        continue;
      }
      if (ch === '"') {
        inDouble = true;
        i++;
        continue;
      }
      if (ch === "`") {
        inBacktick = true;
        i++;
        continue;
      }
      if (
        ch === "#" &&
        (i === start || input[i - 1] === " " || input[i - 1] === "\t" || input[i - 1] === "\n")
      ) {
        while (i < len && input[i] !== "\n") i++;
        continue;
      }
      if (ch === "(") {
        depth++;
        i++;
        continue;
      }
      if (ch === ")") {
        depth--;
        if (depth === 0) {
          return { content: input.slice(start, i), next: i + 1 };
        }
        i++;
        continue;
      }
      i++;
    }
    return null;
  }

  /** Scan balanced brace parameter expansion `${...}` starting right after `${`. */
  function scanBraceExpansion(start: number): { content: string; next: number } | null {
    let i = start;
    let depth = 1;
    let inSingle = false;
    let inDouble = false;

    while (i < len) {
      const ch = input[i] ?? "";
      if (inSingle) {
        if (ch === "'") inSingle = false;
        i++;
        continue;
      }
      if (inDouble) {
        if (ch === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (ch === '"') inDouble = false;
        i++;
        continue;
      }
      if (ch === "\\" && i + 1 < len) {
        i += 2;
        continue;
      }
      if (ch === "'") {
        inSingle = true;
        i++;
        continue;
      }
      if (ch === '"') {
        inDouble = true;
        i++;
        continue;
      }
      if (ch === "$" && input[i + 1] === "(") {
        const sub = scanBalancedParen(i + 2);
        if (!sub) return null;
        i = sub.next;
        continue;
      }
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) return { content: input.slice(start, i), next: i + 1 };
      }
      i++;
    }
    return null;
  }

  /** Extract any embedded `$(...)` inside an arithmetic or complex `${...}` expression. */
  function collectNestedCmdSubs(expr: string, parts: WordPart[]): void {
    let j = 0;
    while (j < expr.length) {
      if (expr[j] === "$" && expr[j + 1] === "(" && expr[j + 2] !== "(") {
        let depth = 1;
        let k = j + 2;
        while (k < expr.length && depth > 0) {
          if (expr[k] === "(") depth++;
          else if (expr[k] === ")") depth--;
          k++;
        }
        if (depth === 0) {
          const inner = expr.slice(j + 2, k - 1);
          parts.push({ kind: "cmdsub", script: inner, raw: expr.slice(j, k) });
          j = k;
          continue;
        }
      }
      j++;
    }
  }

  /** Read a `$...` expansion starting at `pos` (where `input[pos] === "$"`). */
  function readDollar(parts: WordPart[], inDoubleQuotes: boolean): void {
    const start = pos;
    const next = input[pos + 1] ?? "";

    // ANSI-C quoting $'...' (only outside double quotes)
    if (!inDoubleQuotes && next === "'") {
      pos += 2;
      let decoded = "";
      while (pos < len) {
        const c = input[pos] ?? "";
        if (c === "'") {
          pos++;
          appendLiteral(parts, decoded);
          return;
        }
        if (c === "\\" && pos + 1 < len) {
          const esc = decodeAnsiCEscape(input, pos + 1);
          decoded += esc.char;
          pos = esc.next;
          continue;
        }
        decoded += c;
        pos++;
      }
      markOpaque("unterminated ANSI-C quote");
      appendLiteral(parts, decoded);
      return;
    }

    // Locale string $"..." (outside double quotes)
    if (!inDoubleQuotes && next === '"') {
      pos++;
      readDoubleQuote(parts);
      return;
    }

    // Arithmetic expansion $((...))
    if (next === "(" && input[pos + 2] === "(") {
      const outer = scanBalancedParen(pos + 2);
      if (!outer || !outer.content.endsWith(")")) {
        markOpaque("unterminated arithmetic expansion");
        parts.push({ kind: "dynamic", raw: input.slice(start) });
        pos = len;
        return;
      }
      const raw = input.slice(start, outer.next);
      const inner = outer.content.slice(0, -1);
      collectNestedCmdSubs(inner, parts);
      parts.push({ kind: "dynamic", raw });
      pos = outer.next;
      return;
    }

    // Command substitution $(...)
    if (next === "(") {
      const sub = scanBalancedParen(pos + 2);
      if (!sub) {
        markOpaque("unterminated command substitution");
        parts.push({ kind: "dynamic", raw: input.slice(start) });
        pos = len;
        return;
      }
      const raw = input.slice(start, sub.next);
      parts.push({ kind: "cmdsub", script: sub.content, raw });
      pos = sub.next;
      return;
    }

    // Brace parameter expansion ${...}
    if (next === "{") {
      const sub = scanBraceExpansion(pos + 2);
      if (!sub) {
        markOpaque("unterminated brace expansion");
        parts.push({ kind: "dynamic", raw: input.slice(start) });
        pos = len;
        return;
      }
      const raw = input.slice(start, sub.next);
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(sub.content)) {
        parts.push({ kind: "var", name: sub.content });
      } else {
        collectNestedCmdSubs(sub.content, parts);
        parts.push({ kind: "dynamic", raw });
      }
      pos = sub.next;
      return;
    }

    // Simple variable $VAR
    if (isIdentStart(next)) {
      let end = pos + 2;
      while (end < len && isIdentPart(input[end] ?? "")) end++;
      const name = input.slice(pos + 1, end);
      parts.push({ kind: "var", name });
      pos = end;
      return;
    }

    // Special parameters $?, $$, $!, $#, $@, $*, $0-$9, $-
    if (
      next !== "" &&
      (isAsciiDigit(next) ||
        next === "?" ||
        next === "$" ||
        next === "!" ||
        next === "#" ||
        next === "@" ||
        next === "*" ||
        next === "-")
    ) {
      parts.push({ kind: "dynamic", raw: input.slice(pos, pos + 2) });
      pos += 2;
      return;
    }

    // Literal `$`
    appendLiteral(parts, "$");
    pos++;
  }

  function readBacktick(parts: WordPart[], inDoubleQuotes: boolean): void {
    const start = pos;
    pos++; // skip opening `
    let script = "";
    while (pos < len) {
      const c = input[pos] ?? "";
      if (c === "`") {
        pos++;
        parts.push({ kind: "cmdsub", script, raw: input.slice(start, pos) });
        return;
      }
      if (c === "\\" && pos + 1 < len) {
        const nx = input[pos + 1] ?? "";
        if (nx === "$" || nx === "`" || nx === "\\" || (inDoubleQuotes && nx === '"')) {
          script += nx;
          pos += 2;
          continue;
        }
        if (nx === "\n") {
          pos += 2;
          continue;
        }
      }
      script += c;
      pos++;
    }
    markOpaque("unterminated backtick substitution");
    parts.push({ kind: "dynamic", raw: input.slice(start) });
  }

  function readDoubleQuote(parts: WordPart[]): void {
    pos++; // skip opening "
    while (pos < len) {
      const c = input[pos] ?? "";
      if (c === '"') {
        pos++;
        return;
      }
      if (c === "\\" && pos + 1 < len) {
        const nx = input[pos + 1] ?? "";
        if (nx === "\n") {
          pos += 2;
          continue;
        }
        if (nx === '"' || nx === "\\" || nx === "$" || nx === "`") {
          appendLiteral(parts, nx);
          pos += 2;
          continue;
        }
        appendLiteral(parts, `\\${nx}`);
        pos += 2;
        continue;
      }
      if (c === "$") {
        readDollar(parts, true);
        continue;
      }
      if (c === "`") {
        readBacktick(parts, true);
        continue;
      }
      appendLiteral(parts, c);
      pos++;
    }
    markOpaque("unterminated double quote");
  }

  function readSingleQuote(parts: WordPart[]): void {
    pos++; // skip opening '
    const start = pos;
    while (pos < len) {
      if (input[pos] === "'") {
        appendLiteral(parts, input.slice(start, pos));
        pos++;
        return;
      }
      pos++;
    }
    markOpaque("unterminated single quote");
    appendLiteral(parts, input.slice(start));
  }

  function readWord(): ShellWord {
    const start = pos;
    const parts: WordPart[] = [];
    let quoted = false;

    while (pos < len) {
      const c = input[pos] ?? "";
      if (c === "\\" && input[pos + 1] === "\n") {
        pos += 2;
        continue;
      }
      if (META_CHARS.has(c)) {
        // Process substitution <(...) or >(...) inside word position
        if ((c === "<" || c === ">") && input[pos + 1] === "(") {
          const sub = scanBalancedParen(pos + 2);
          if (!sub) {
            markOpaque("unterminated process substitution");
            parts.push({ kind: "dynamic", raw: input.slice(pos) });
            pos = len;
            break;
          }
          parts.push({ kind: "procsub", direction: c, script: sub.content });
          pos = sub.next;
          continue;
        }
        break;
      }
      // Zsh process substitution =(...) is not POSIX sh -> mark opaque
      if (c === "=" && input[pos + 1] === "(" && pos === start) {
        markOpaque("unsupported zsh =(...) syntax");
        const sub = scanBalancedParen(pos + 2);
        if (sub) {
          parts.push({ kind: "dynamic", raw: input.slice(pos, sub.next) });
          pos = sub.next;
        } else {
          parts.push({ kind: "dynamic", raw: input.slice(pos) });
          pos = len;
        }
        break;
      }
      if (c === "'") {
        quoted = true;
        readSingleQuote(parts);
        continue;
      }
      if (c === '"') {
        quoted = true;
        readDoubleQuote(parts);
        continue;
      }
      if (c === "\\" && pos + 1 < len) {
        quoted = true;
        appendLiteral(parts, input[pos + 1] ?? "");
        pos += 2;
        continue;
      }
      if (c === "$") {
        if (input[pos + 1] === "'" || input[pos + 1] === '"') quoted = true;
        readDollar(parts, false);
        continue;
      }
      if (c === "`") {
        readBacktick(parts, false);
        continue;
      }
      appendLiteral(parts, c);
      pos++;
    }

    const raw = input.slice(start, pos);
    return { raw, parts, quoted };
  }

  function consumePendingHeredocs(): void {
    while (pendingHeredocs.length > 0) {
      const hd = pendingHeredocs.shift();
      if (!hd) break;
      const lines: string[] = [];
      let found = false;
      while (pos < len) {
        const nl = input.indexOf("\n", pos);
        const lineEnd = nl === -1 ? len : nl;
        const line = input.slice(pos, lineEnd);
        pos = nl === -1 ? len : nl + 1;
        const check = hd.stripTabs ? line.replace(/^\t+/, "") : line;
        if (check === hd.delimiter) {
          found = true;
          break;
        }
        lines.push(hd.stripTabs ? line.replace(/^\t+/, "") : line);
      }
      hd.token.heredocBody = lines.join("\n");
      if (!found) {
        markOpaque(`unterminated here-doc '${hd.delimiter}'`);
      }
    }
  }

  function tryReadRedirect(fd: number | null): boolean {
    const c = input[pos] ?? "";
    const c2 = input.slice(pos, pos + 2);
    const c3 = input.slice(pos, pos + 3);

    let op: RedirectOp | null = null;
    let advance = 0;

    if (c3 === "<<-" || c3 === "<<<" || c3 === "&>>") {
      op = c3;
      advance = 3;
    } else if (
      c2 === ">>" ||
      c2 === ">|" ||
      c2 === "<>" ||
      c2 === "&>" ||
      c2 === ">&" ||
      c2 === "<&" ||
      c2 === "<<"
    ) {
      op = c2;
      advance = 2;
    } else if ((c === ">" || c === "<") && input[pos + 1] !== "(") {
      op = c;
      advance = 1;
    }

    if (op === null) return false;
    pos += advance;
    const redirTok: LexToken = { kind: "redir", value: op, fd, redirOp: op };
    tokens.push(redirTok);

    // If this is a here-doc, immediately lex its delimiter word and enqueue body consumption
    if (op === "<<" || op === "<<-") {
      while (pos < len && (input[pos] === " " || input[pos] === "\t")) pos++;
      if (pos < len && input[pos] !== "\n") {
        const delimWord = readWord();
        tokens.push({ kind: "word", value: delimWord.raw, word: delimWord });
        const delim = delimWord.parts
          .map((p) => (p.kind === "literal" ? p.text : p.kind === "var" ? `$${p.name}` : ""))
          .join("");
        pendingHeredocs.push({
          token: redirTok,
          delimiter: delim,
          stripTabs: op === "<<-",
        });
      } else {
        markOpaque("missing here-doc delimiter");
      }
    }
    return true;
  }

  while (pos < len) {
    const ch = input[pos] ?? "";

    // Horizontal whitespace
    if (ch === " " || ch === "\t") {
      pos++;
      continue;
    }

    // Line continuation outside quotes
    if (ch === "\\" && input[pos + 1] === "\n") {
      pos += 2;
      continue;
    }

    // Comment
    if (ch === "#") {
      while (pos < len && input[pos] !== "\n") pos++;
      continue;
    }

    // Newline (also triggers pending here-doc bodies)
    if (ch === "\n") {
      pos++;
      tokens.push({ kind: "newline", value: "\n" });
      if (pendingHeredocs.length > 0) consumePendingHeredocs();
      continue;
    }

    // Process substitution at start of token: <(...) or >(...)
    if ((ch === "<" || ch === ">") && input[pos + 1] === "(") {
      const word = readWord();
      tokens.push({ kind: "word", value: word.raw, word });
      continue;
    }

    // Leading fd digits followed immediately by `<` or `>` (e.g. 2>&1, 1>file)
    if (isAsciiDigit(ch)) {
      let end = pos;
      while (end < len && isAsciiDigit(input[end] ?? "")) end++;
      const after = input[end] ?? "";
      if ((after === "<" || after === ">") && input[end + 1] !== "(") {
        const fdNum = Number.parseInt(input.slice(pos, end), 10);
        pos = end;
        if (tryReadRedirect(fdNum)) continue;
      }
    }

    // Multi-char operators
    const three = input.slice(pos, pos + 3);
    const two = input.slice(pos, pos + 2);
    if (three === ";;&") {
      tokens.push({ kind: "op", value: three });
      pos += 3;
      continue;
    }
    if (two === "&&" || two === "||" || two === ";;" || two === ";&" || two === "|&") {
      tokens.push({ kind: "op", value: two });
      pos += 2;
      continue;
    }

    // Redirections (&>, &>>, >, <, etc.)
    if (ch === ">" || ch === "<" || (ch === "&" && input[pos + 1] === ">")) {
      if (tryReadRedirect(null)) continue;
    }

    // Single-char operators
    if (ch === "|" || ch === "&" || ch === ";" || ch === "(" || ch === ")") {
      tokens.push({ kind: "op", value: ch });
      pos++;
      continue;
    }

    // Word token
    const word = readWord();
    if (word.raw.length === 0) {
      markOpaque(`unexpected character '${ch}'`);
      pos++;
      continue;
    }
    tokens.push({ kind: "word", value: word.raw, word });
  }

  if (pendingHeredocs.length > 0) consumePendingHeredocs();
  tokens.push({ kind: "eof", value: "" });
  return { tokens, opaque, error };
}
