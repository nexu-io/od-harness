export const BEGIN: RegExp = /^ {0,3}<!--\s*od-harness:begin\b/;
export const END: RegExp = /^ {0,3}<!--\s*od-harness:end\b/;

interface MarkdownLine {
  text: string;
  number: number;
  start: number;
  end: number;
}

export function* proseLines(text: string): Generator<MarkdownLine> {
  let fence: string | undefined;
  let number = 0;
  for (const match of text.matchAll(/[^\r\n]*(?:\r\n|[\n\r]|$)/g)) {
    const raw = match[0];
    if (!raw) break;
    const line = raw.replace(/\r?\n$|\r$/, "");
    const start = match.index;
    number++;
    const marker = /^ {0,3}(?:> ?)*(\x60{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker?.[1]?.startsWith(fence) && !marker[2]?.trim()) fence = undefined;
    } else if (marker?.[1] && (!marker[1].startsWith("`") || !marker[2]?.includes("`"))) {
      fence = marker[1];
    } else {
      yield { text: line, number, start, end: start + raw.length };
    }
  }
}
