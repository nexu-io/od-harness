export interface InlineToken {
  readonly text: string;
  readonly start: number;
  readonly end: number;
  readonly literal?: string;
}

const REGEXP_PREFIX =
  /^(?:[({[=,:;!&|?+*~%^<>-]|return|throw|case|yield|await|typeof|void|delete|in|of|else|do)$/;
const CONTROL_PAREN = /^(?:if|while|for|with|switch|catch)$/;
const BLOCK_PREFIX = /^(?:|;|else|do|try|catch|finally)$/;
const LINE_BREAK = /[\r\n\u2028\u2029]/;
const REGEXP_STATEMENT_END = /^\s*(?:[;},)\]]|\.(?!\d)|$)/;
export const REGEXP_TOKEN = "<regexp>";

export function tokenizeInlineCode(code: string, interpreter: string): InlineToken[] | null {
  const node = interpreter === "node" || interpreter === "deno" || interpreter === "bun";
  const comments = node ? /\/\*[^]*?\*\/|\/\/[^\r\n]*/.source : /#[^\r\n]*/.source;
  const quoted = /("""|'''|['"`])(?:\\[^]|(?!\1)[^\\])*\1/.source;
  const decimal = /\d(?:_?\d)*\.(?:\d(?:_?\d)*)?(?:[eE][+-]?\d(?:_?\d)*)?/.source;
  const matcher = new RegExp(
    [
      quoted,
      comments,
      ...(node ? [decimal] : []),
      /[A-Za-z_$][\w$]*|\r?\n|\+\+|--|[^\s]/.source,
    ].join("|"),
    "g",
  );
  const regexLiteral = /\/(?:\\[^\r\n]|\[(?:\\[^\r\n]|[^\]\\\r\n])*\]|[^/\\[\r\n])+\/([a-z]*)/iy;
  const quoteMatcher = new RegExp(quoted + "|['\"`]", "g");
  const tokens: InlineToken[] = [];
  const controlParens: boolean[] = [];
  const blockBraces: boolean[] = [];
  let previous = "";
  let previousEnd = 0;
  let previousWasMember = false;
  let regexpMayStart = true;
  for (let match = matcher.exec(code); match !== null; match = matcher.exec(code)) {
    const [text, quote] = match;
    if (quote === undefined && /^(?:\/\/|\/\*|#)/.test(text)) continue;
    const start = match.index;
    if (node && text === "/") {
      if (code[start + 1] === "*") return null;
      if (regexpMayStart || previous === "}" || LINE_BREAK.test(code.slice(previousEnd, start))) {
        regexLiteral.lastIndex = start;
        const regexp = regexLiteral.exec(code);
        if (regexpMayStart && !regexp) return null;
        if (regexp) {
          const end = regexLiteral.lastIndex;
          // At an ambiguous boundary, a closing slash can also be a division operator.
          const partialQuote =
            !regexpMayStart && regexp[0].match(quoteMatcher)?.some((part) => part.length === 1);
          const statement =
            regexp[1] === "" &&
            REGEXP_STATEMENT_END.test(code.slice(end)) &&
            (!partialQuote || /^\/['"]\/$/.test(regexp[0]));
          if (regexpMayStart || statement) {
            matcher.lastIndex = end;
            tokens.push({ text: REGEXP_TOKEN, start, end });
            previous = REGEXP_TOKEN;
            previousEnd = end;
            previousWasMember = false;
            regexpMayStart = false;
            continue;
          }
          if (partialQuote) return null;
        }
      }
    }
    if (quote === undefined && /^['"`]$/.test(text)) return null;
    tokens.push({
      text,
      start,
      end: matcher.lastIndex,
      ...(quote === undefined ? {} : { literal: text.slice(quote.length, -quote.length) }),
    });
    if (!node || isLineBreak(text)) continue;
    const member = previous === ".";
    if (text === "(") controlParens.push(!previousWasMember && CONTROL_PAREN.test(previous));
    if (text === "{") {
      blockBraces.push(BLOCK_PREFIX.test(previous) || (previous === ")" && regexpMayStart));
    }
    if (text === ")") regexpMayStart = controlParens.pop() ?? false;
    else if (text === "}") regexpMayStart = blockBraces.pop() ?? false;
    else regexpMayStart = !member && REGEXP_PREFIX.test(text);
    previousWasMember = member;
    previous = text;
    previousEnd = matcher.lastIndex;
  }
  return tokens;
}

export function literalInlineMember(
  tokens: readonly InlineToken[],
  index: number,
  python: boolean,
): { name: string; receiver: number; end: number } | undefined {
  const name = tokens[index]?.literal;
  if (name === undefined) return undefined;
  const before = (offset: number) => tokens[index - offset]?.text;
  const after = tokens[index + 1]?.text;
  const bracket = before(1) === "[" && after === "]";
  const end = index + 1;
  if (!python) {
    if (!bracket) return undefined;
    const receiver = before(2) === "." && before(3) === "?" ? index - 4 : index - 2;
    return /^(?:[\w$]+|[)\]])$/.test(tokens[receiver]?.text ?? "")
      ? { name, receiver, end }
      : undefined;
  }

  const get = before(1) === "(" && before(2) === "get" && before(3) === "." && after === ")";
  if (!bracket && !get) return undefined;
  const dictionary = bracket ? 2 : 4;
  if (before(dictionary) === "__dict__" && before(dictionary + 1) === ".") {
    return { name, receiver: index - dictionary - 2, end };
  }
  if (
    before(dictionary) === ")" &&
    /^[A-Za-z_]\w*$/.test(before(dictionary + 1) ?? "") &&
    before(dictionary + 2) === "(" &&
    before(dictionary + 3) === "vars"
  ) {
    return { name, receiver: index - dictionary - 1, end };
  }
  return undefined;
}

function isLineBreak(text: string): boolean {
  return text === "\n" || text === "\r\n";
}

const CLOSERS = new Map([
  ["(", ")"],
  ["[", "]"],
  ["{", "}"],
]);

export interface InlineGroup {
  readonly args: readonly InlineToken[][];
  readonly end: number;
}

export function inlineGroup(tokens: readonly InlineToken[], open: number): InlineGroup | null {
  const initial = CLOSERS.get(tokens[open]?.text ?? "");
  return initial === undefined ? null : readInlineArguments(tokens, open + 1, initial);
}

export function inlineStatement(tokens: readonly InlineToken[], start: number): InlineGroup | null {
  return readInlineArguments(tokens, start);
}

function readInlineArguments(
  tokens: readonly InlineToken[],
  start: number,
  initial?: string,
): InlineGroup | null {
  const closers = initial === undefined ? [] : [initial];
  const args: InlineToken[][] = [];
  let arg: InlineToken[] = [];
  let i = start;
  for (; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === undefined) break;
    const { text } = token;
    if (initial === undefined && closers.length === 0) {
      if (/^(?:[;)}\]]|if|unless|while|until|for|do|and|or)$/.test(text)) break;
      if (isLineBreak(text)) {
        if (arg.length !== 0 || args.length === 0) break;
        continue;
      }
    }
    if (text === closers.at(-1)) {
      closers.pop();
      if (initial !== undefined && closers.length === 0) {
        if (arg.length > 0) args.push(arg);
        return { args, end: i };
      }
    } else if (text === "," && closers.length === (initial === undefined ? 0 : 1)) {
      args.push(arg);
      arg = [];
      continue;
    } else {
      const closer = CLOSERS.get(text);
      if (closer !== undefined) closers.push(closer);
    }
    if (!isLineBreak(text)) arg.push(token);
  }
  if (initial === undefined && closers.length === 0) {
    if (arg.length > 0) args.push(arg);
    return { args, end: i };
  }
  return null;
}
