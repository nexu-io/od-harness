export interface InlineToken {
  readonly text: string;
  readonly start: number;
  readonly end: number;
  readonly literal?: string;
}

export function tokenizeInlineCode(code: string, interpreter: string): InlineToken[] {
  const node = interpreter === "node" || interpreter === "deno" || interpreter === "bun";
  const comments = node ? /\/\*[^]*?\*\/|\/\/[^\r\n]*/.source : /#[^\r\n]*/.source;
  const quoted = /("""|'''|['"`])(?:\\[^]|(?!\1)[^\\])*\1/.source;
  const tokens = new RegExp(
    [quoted, comments, /[A-Za-z_$][\w$]*|\r?\n|[^\s]/.source].join("|"),
    "g",
  );
  return [...code.matchAll(tokens)].flatMap((match): InlineToken[] => {
    const [text, quote] = match;
    if (quote === undefined && /^(?:\/\/|\/\*|#)/.test(text)) return [];
    const start = match.index;
    return [
      {
        text,
        start,
        end: start + text.length,
        ...(quote === undefined ? {} : { literal: text.slice(quote.length, -quote.length) }),
      },
    ];
  });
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
  if (initial === undefined) return null;
  const closers = [initial];
  const args: InlineToken[][] = [];
  let arg: InlineToken[] = [];
  for (let i = open + 1; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === undefined) break;
    const { text } = token;
    if (text === closers.at(-1)) {
      closers.pop();
      if (closers.length === 0) {
        if (arg.length > 0) args.push(arg);
        return { args, end: i };
      }
    } else if (text === "," && closers.length === 1) {
      args.push(arg);
      arg = [];
      continue;
    } else {
      const closer = CLOSERS.get(text);
      if (closer !== undefined) closers.push(closer);
    }
    if (text !== "\n" && text !== "\r\n") arg.push(token);
  }
  return null;
}
