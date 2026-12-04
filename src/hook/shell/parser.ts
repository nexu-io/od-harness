// Zero-dependency recursive descent POSIX sh parser (Plan 2.1.6).
import { lexShell, type LexToken } from "./lexer.ts";
import type {
  AndOrNode,
  CaseNode,
  CommandListNode,
  CommandNode,
  ForNode,
  GroupNode,
  IfNode,
  LoopNode,
  ParseShellResult,
  PipelineNode,
  ShellAssignment,
  ShellRedirect,
  ShellWord,
  SimpleCommandNode,
  SubshellNode,
} from "./types.ts";

const TERMINATOR_WORDS = new Set(["then", "elif", "else", "fi", "do", "done", "esac", "}"]);

function wordStaticLiteral(word: ShellWord): string | null {
  if (word.quoted) return null;
  if (word.parts.length === 0) return "";
  if (word.parts.length === 1 && word.parts[0]?.kind === "literal") {
    return word.parts[0].text;
  }
  return null;
}

function trySplitAssignment(word: ShellWord): ShellAssignment | null {
  const first = word.parts[0];
  if (!first || first.kind !== "literal") return null;
  const eqIdx = first.text.indexOf("=");
  if (eqIdx <= 0) return null;
  const name = first.text.slice(0, eqIdx);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return null;
  // Reject if the `NAME=` part was quoted (e.g. `'FOO'=bar` is a command name, not an assignment)
  const rawEqIdx = word.raw.indexOf("=");
  if (rawEqIdx !== eqIdx || word.raw.slice(0, eqIdx) !== name) return null;

  const restFirst = first.text.slice(eqIdx + 1);
  const valueParts =
    restFirst.length > 0
      ? [{ kind: "literal" as const, text: restFirst }, ...word.parts.slice(1)]
      : word.parts.slice(1);
  const valueRaw = word.raw.slice(eqIdx + 1);
  return {
    name,
    value: { raw: valueRaw, parts: valueParts, quoted: word.quoted },
    raw: word.raw,
  };
}

export function parseShell(input: string): ParseShellResult {
  const lexed = lexShell(input);
  const tokens = lexed.tokens;
  let pos = 0;
  let opaque = lexed.opaque;
  let parseError: string | null = lexed.error;

  function markOpaque(msg: string): void {
    opaque = true;
    if (parseError === null) parseError = msg;
  }

  function peek(offset = 0): LexToken {
    return tokens[pos + offset] ?? { kind: "eof", value: "" };
  }

  function advance(): LexToken {
    const tok = peek();
    if (tok.kind !== "eof") pos++;
    return tok;
  }

  function skipNewlines(): void {
    while (peek().kind === "newline") advance();
  }

  function isReservedWord(word: string): boolean {
    const tok = peek();
    return tok.kind === "word" && tok.word !== undefined && wordStaticLiteral(tok.word) === word;
  }

  function isListStop(stopWords: ReadonlySet<string>): boolean {
    const tok = peek();
    if (tok.kind === "eof") return true;
    if (
      tok.kind === "op" &&
      (tok.value === ")" || tok.value === ";;" || tok.value === ";&" || tok.value === ";;&")
    ) {
      return true;
    }
    if (tok.kind === "word" && tok.word !== undefined) {
      const lit = wordStaticLiteral(tok.word);
      if (lit !== null && stopWords.has(lit)) return true;
    }
    return false;
  }

  function parseRedirect(): ShellRedirect | null {
    const tok = peek();
    if (tok.kind !== "redir" || !tok.redirOp) return null;
    advance();
    const targetTok = peek();
    if (targetTok.kind !== "word" || !targetTok.word) {
      markOpaque(`missing target for redirection '${tok.redirOp}'`);
      return {
        fd: tok.fd ?? null,
        op: tok.redirOp,
        target: { raw: "", parts: [], quoted: false },
        ...(tok.heredocBody !== undefined ? { heredocBody: tok.heredocBody } : {}),
      };
    }
    advance();
    return {
      fd: tok.fd ?? null,
      op: tok.redirOp,
      target: targetTok.word,
      ...(tok.heredocBody !== undefined ? { heredocBody: tok.heredocBody } : {}),
      ...(tok.heredocQuoted !== undefined ? { heredocQuoted: tok.heredocQuoted } : {}),
    };
  }

  function parseTrailingRedirects(): ShellRedirect[] {
    const redirects: ShellRedirect[] = [];
    while (peek().kind === "redir") {
      const r = parseRedirect();
      if (r) redirects.push(r);
    }
    return redirects;
  }

  function parseCommandList(stopWords: ReadonlySet<string>): CommandListNode {
    const items: AndOrNode[] = [];
    while (true) {
      while (
        peek().kind === "newline" ||
        (peek().kind === "op" && (peek().value === ";" || peek().value === "&"))
      ) {
        advance();
      }
      if (isListStop(stopWords)) break;
      const before = pos;
      const andOr = parseAndOr();
      if (andOr) items.push(andOr);
      // Consume list separators
      if (peek().kind === "op" && (peek().value === ";" || peek().value === "&")) {
        advance();
      } else if (peek().kind === "newline") {
        advance();
      } else if (!isListStop(stopWords)) {
        if (pos === before) {
          const bad = advance();
          markOpaque(`unexpected token '${bad.value}'`);
        }
      }
    }
    return { items };
  }

  function parseAndOr(): AndOrNode | null {
    const first = parsePipeline();
    if (!first) return null;
    const rest: { op: "&&" | "||"; pipeline: PipelineNode }[] = [];
    while (peek().kind === "op" && (peek().value === "&&" || peek().value === "||")) {
      const op = advance().value as "&&" | "||";
      skipNewlines();
      const next = parsePipeline();
      if (!next) {
        markOpaque(`expected command after '${op}'`);
        break;
      }
      rest.push({ op, pipeline: next });
    }
    return { first, rest };
  }

  function parsePipeline(): PipelineNode | null {
    let negated = false;
    while (isReservedWord("!")) {
      negated = !negated;
      advance();
    }
    const first = parseCommand();
    if (!first) return null;
    const commands: CommandNode[] = [first];
    while (peek().kind === "op" && (peek().value === "|" || peek().value === "|&")) {
      advance();
      skipNewlines();
      const next = parseCommand();
      if (!next) {
        markOpaque("expected command after pipe");
        break;
      }
      commands.push(next);
    }
    return { negated, commands };
  }

  function parseSubshell(): SubshellNode {
    advance(); // consume '('
    const body = parseCommandList(new Set());
    if (peek().kind === "op" && peek().value === ")") {
      advance();
    } else {
      markOpaque("unterminated subshell '('");
    }
    const redirects = parseTrailingRedirects();
    return { type: "subshell", body, redirects };
  }

  function parseGroup(): GroupNode {
    advance(); // consume '{'
    const body = parseCommandList(new Set(["}"]));
    if (isReservedWord("}")) {
      advance();
    } else {
      markOpaque("unterminated brace group '{'");
    }
    const redirects = parseTrailingRedirects();
    return { type: "group", body, redirects };
  }

  function parseIf(): IfNode {
    advance(); // consume 'if'
    const branches: { condition: CommandListNode; body: CommandListNode }[] = [];
    let elseBody: CommandListNode | null = null;

    while (true) {
      const condition = parseCommandList(new Set(["then", "elif", "else", "fi"]));
      if (isReservedWord("then")) {
        advance();
      } else {
        markOpaque("expected 'then' in if statement");
      }
      const body = parseCommandList(new Set(["elif", "else", "fi"]));
      branches.push({ condition, body });
      if (isReservedWord("elif")) {
        advance();
        continue;
      }
      if (isReservedWord("else")) {
        advance();
        elseBody = parseCommandList(new Set(["fi"]));
      }
      break;
    }

    if (isReservedWord("fi")) {
      advance();
    } else {
      markOpaque("expected 'fi' to close if statement");
    }
    const redirects = parseTrailingRedirects();
    return { type: "if", branches, elseBody, redirects };
  }

  function parseLoop(kind: "while" | "until"): LoopNode {
    advance(); // consume 'while' or 'until'
    const condition = parseCommandList(new Set(["do", "done"]));
    if (isReservedWord("do")) {
      advance();
    } else {
      markOpaque(`expected 'do' in ${kind} loop`);
    }
    const body = parseCommandList(new Set(["done"]));
    if (isReservedWord("done")) {
      advance();
    } else {
      markOpaque(`expected 'done' to close ${kind} loop`);
    }
    const redirects = parseTrailingRedirects();
    return { type: "loop", kind, condition, body, redirects };
  }

  function parseFor(): ForNode {
    advance(); // consume 'for'
    // Handle bash C-style for (( ... )) as opaque header + body
    if (
      peek().kind === "op" &&
      peek().value === "(" &&
      peek(1).kind === "op" &&
      peek(1).value === "("
    ) {
      markOpaque("C-style for loop header");
      let depth = 0;
      while (peek().kind !== "eof") {
        const t = advance();
        if (t.kind === "op" && t.value === "(") depth++;
        else if (t.kind === "op" && t.value === ")") {
          depth--;
          if (depth <= 0) break;
        }
      }
      while (peek().kind === "newline" || (peek().kind === "op" && peek().value === ";")) advance();
      if (isReservedWord("do")) advance();
      const body = parseCommandList(new Set(["done"]));
      if (isReservedWord("done")) advance();
      return { type: "for", variable: "_", items: [], body, redirects: parseTrailingRedirects() };
    }

    let variable = "_";
    const forVarTok = peek();
    if (forVarTok.kind === "word" && forVarTok.word) {
      const lit = wordStaticLiteral(forVarTok.word);
      variable = lit ?? forVarTok.value;
      advance();
    } else {
      markOpaque("expected loop variable after 'for'");
    }

    skipNewlines();
    const items: ShellWord[] = [];
    if (isReservedWord("in")) {
      advance();
      while (true) {
        const itemTok = peek();
        if (itemTok.kind !== "word" || !itemTok.word) break;
        items.push(itemTok.word);
        advance();
      }
    }
    while (peek().kind === "newline" || (peek().kind === "op" && peek().value === ";")) {
      advance();
    }
    if (isReservedWord("do")) {
      advance();
    } else {
      markOpaque("expected 'do' in for loop");
    }
    const body = parseCommandList(new Set(["done"]));
    if (isReservedWord("done")) {
      advance();
    } else {
      markOpaque("expected 'done' to close for loop");
    }
    const redirects = parseTrailingRedirects();
    return { type: "for", variable, items, body, redirects };
  }

  function parseCase(): CaseNode {
    advance(); // consume 'case'
    const subjTok = peek();
    const subject: ShellWord =
      subjTok.kind === "word" && subjTok.word
        ? (advance(), subjTok.word)
        : { raw: "", parts: [], quoted: false };
    skipNewlines();
    if (isReservedWord("in")) {
      advance();
    } else {
      markOpaque("expected 'in' in case statement");
    }

    const clauses: { patterns: ShellWord[]; body: CommandListNode }[] = [];
    while (true) {
      skipNewlines();
      if (peek().kind === "eof" || isReservedWord("esac")) break;
      // Optional leading '(' in case pattern
      if (peek().kind === "op" && peek().value === "(") advance();
      const patterns: ShellWord[] = [];
      while (true) {
        const patTok = peek();
        if (patTok.kind !== "word" || !patTok.word) break;
        patterns.push(patTok.word);
        advance();
        if (peek().kind === "op" && peek().value === "|") {
          advance();
          continue;
        }
        break;
      }
      if (peek().kind === "op" && peek().value === ")") {
        advance();
      } else {
        markOpaque("expected ')' in case clause");
        break;
      }
      const body = parseCommandList(new Set(["esac"]));
      clauses.push({ patterns, body });
      if (
        peek().kind === "op" &&
        (peek().value === ";;" || peek().value === ";&" || peek().value === ";;&")
      ) {
        advance();
      }
    }
    if (isReservedWord("esac")) {
      advance();
    } else {
      markOpaque("expected 'esac' to close case statement");
    }
    const redirects = parseTrailingRedirects();
    return { type: "case", subject, clauses, redirects };
  }

  function parseFunctionKeyword(): CommandNode | null {
    advance(); // consume 'function'
    if (peek().kind !== "word" || !peek().word) {
      markOpaque("expected function name");
      return null;
    }
    const name = wordStaticLiteral(peek().word!) ?? peek().value;
    advance();
    if (
      peek().kind === "op" &&
      peek().value === "(" &&
      peek(1).kind === "op" &&
      peek(1).value === ")"
    ) {
      advance();
      advance();
    }
    skipNewlines();
    const body = parseCommand();
    if (!body) {
      markOpaque(`expected body for function '${name}'`);
      return null;
    }
    return { type: "function", name, body };
  }

  function parseSimpleCommand(): SimpleCommandNode | null {
    const assignments: ShellAssignment[] = [];
    const words: ShellWord[] = [];
    const redirects: ShellRedirect[] = [];
    const rawParts: string[] = [];

    while (true) {
      const tok = peek();
      if (tok.kind === "redir") {
        const r = parseRedirect();
        if (r) {
          redirects.push(r);
          rawParts.push(`${r.fd ?? ""}${r.op}${r.target.raw}`);
        }
        continue;
      }
      if (tok.kind === "word" && tok.word) {
        const lit = wordStaticLiteral(tok.word);
        if (words.length === 0 && assignments.length === 0 && redirects.length === 0) {
          if (lit !== null && TERMINATOR_WORDS.has(lit)) break;
        }
        advance();
        rawParts.push(tok.word.raw);
        if (words.length === 0) {
          const assign = trySplitAssignment(tok.word);
          if (assign) {
            assignments.push(assign);
            continue;
          }
        }
        words.push(tok.word);
        continue;
      }
      break;
    }

    if (assignments.length === 0 && words.length === 0 && redirects.length === 0) {
      return null;
    }
    return {
      type: "simple",
      assignments,
      words,
      redirects,
      raw: rawParts.join(" "),
    };
  }

  function parseCommand(): CommandNode | null {
    const tok = peek();
    if (tok.kind === "eof") return null;

    if (tok.kind === "op" && tok.value === "(") {
      return parseSubshell();
    }

    if (tok.kind === "word" && tok.word) {
      const lit = wordStaticLiteral(tok.word);
      if (lit === "{") return parseGroup();
      if (lit === "if") return parseIf();
      if (lit === "while" || lit === "until") return parseLoop(lit);
      if (lit === "for") return parseFor();
      if (lit === "case") return parseCase();
      if (lit === "function") return parseFunctionKeyword();
      if (lit !== null && TERMINATOR_WORDS.has(lit)) return null;

      // POSIX function definition: `name() compound`
      if (
        lit !== null &&
        /^[A-Za-z_][A-Za-z0-9_-]*$/.test(lit) &&
        peek(1).kind === "op" &&
        peek(1).value === "(" &&
        peek(2).kind === "op" &&
        peek(2).value === ")"
      ) {
        advance(); // name
        advance(); // (
        advance(); // )
        skipNewlines();
        const body = parseCommand();
        if (!body) {
          markOpaque(`expected body for function '${lit}'`);
          return null;
        }
        return { type: "function", name: lit, body };
      }
    }

    return parseSimpleCommand();
  }

  const ast = parseCommandList(new Set());
  if (peek().kind !== "eof") {
    markOpaque(`unexpected trailing token '${peek().value}'`);
  }
  return { ast, opaque, parseError };
}
