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
    const marker = /^ {0,3}(?:> ?)*(\x60{3,}|~{3,})(.*)$/.exec(
      number === 1 ? line.replace(/^\uFEFF/, "") : line,
    );
    if (fence) {
      if (marker?.[1]?.startsWith(fence) && !marker[2]?.trim()) fence = undefined;
    } else if (marker?.[1] && (!marker[1].startsWith("`") || !marker[2]?.includes("`"))) {
      fence = marker[1];
    } else {
      yield { text: line, number, start, end: start + raw.length };
    }
  }
}

interface Location {
  start: number;
  end: number;
  line: number;
}

export function locateManagedBlock(text: string): {
  block?: Location;
  headingEnd?: number;
  malformed: boolean;
} {
  const begins = [];
  const ends = [];
  let headingEnd: number | undefined;
  let previousEnd = 0;
  let previousText = "";
  for (const line of proseLines(text)) {
    const value = line.text.replace(/^\uFEFF/, "");
    if (BEGIN.test(value)) begins.push(line);
    if (END.test(value)) ends.push(line);
    if (
      headingEnd === undefined &&
      (/^ {0,3}#[\t ]+\S/.test(value) ||
        (/^ {0,3}=+[\t ]*$/.test(value) && line.start === previousEnd && previousText.trim()))
    ) {
      headingEnd = line.end;
    }
    previousEnd = line.end;
    previousText = value;
  }
  const location = headingEnd === undefined ? {} : { headingEnd };
  const [begin] = begins;
  const [end] = ends;
  if (!begin && !end) return { ...location, malformed: false };
  if (begins.length !== 1 || ends.length !== 1 || !begin || !end || begin.start >= end.start) {
    return { malformed: true };
  }
  const bom = begin.start === 0 && text.startsWith("\uFEFF") ? 1 : 0;
  return {
    block: { start: begin.start + bom, end: end.end, line: begin.number },
    malformed: false,
  };
}

export function normalizeEol(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}
