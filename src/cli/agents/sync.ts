import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { HARNESS_CONFIG, readHarnessSettings } from "../config.ts";
import { listFiles, UsageError } from "../git.ts";
import {
  AGENTS,
  CLAUDE,
  objectSetting,
  readDocument,
  readPackage,
  repositoryRoot,
} from "./files.ts";
import { BEGIN, END, proseLines } from "./markdown.ts";
import { renderBlock } from "./template.ts";

const MAX_BLOCK_BYTES = 2_048;

interface Location {
  start: number;
  end: number;
  line: number;
}

function locate(text: string): { block?: Location; headingEnd?: number; malformed: boolean } {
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

function eolOf(text: string): string {
  return /\r\n|[\r\n]/.exec(text)?.[0] ?? "\n";
}

function insertBlock(text: string, offset: number | undefined, block: string, eol: string): string {
  const start = offset ?? (text.startsWith("\uFEFF") ? 1 : 0);
  const before = text.slice(0, start);
  const after = text.slice(start);
  const prefix = offset === undefined ? "" : `${/[\r\n]$/.test(before) ? "" : eol}${eol}`;
  const suffix = after && !/^[\r\n]/.test(after) ? eol : "";
  return `${before}${prefix}${block}${suffix}${after}`;
}

function usesPnpm(cwd: string, manager: unknown): boolean {
  if (manager !== undefined) {
    if (manager === "pnpm" || manager === "npm") return manager === "pnpm";
    throw new UsageError(`${HARNESS_CONFIG}: agents.packageManager must be npm or pnpm.`);
  }
  if (existsSync(path.join(cwd, "package.json"))) {
    const declared = readPackage(cwd, "package.json").packageManager;
    if (typeof declared === "string" && /^(?:pnpm|npm)(?:@|$)/.test(declared)) {
      return declared.startsWith("pnpm");
    }
  }
  return ["pnpm-lock.yaml", "pnpm-workspace.yaml"].some((file) => existsSync(path.join(cwd, file)));
}

function firstDifference(actual: string, expected: string): number {
  const lines = expected.match(/[^\r\n]*(?:\r\n|[\n\r]|$)/g) ?? [];
  const before = actual.match(/[^\r\n]*(?:\r\n|[\n\r]|$)/g) ?? [];
  return Math.max(
    0,
    lines.findIndex((line, index) => line !== before[index]),
  );
}

interface SyncResult {
  ok: boolean;
  errors: string[];
  notes: string[];
  bytes: number;
}

export function runAgentsSync(options: { cwd: string; check: boolean }): SyncResult {
  const cwd = repositoryRoot(options.cwd);
  const settings = readHarnessSettings(cwd);
  const agents = objectSetting(settings.agents, "agents");
  const verify = objectSetting(settings.verify, "verify");
  const original = readDocument(cwd, AGENTS) ?? "";
  const scoped = new Map<string, string>();
  const files = new Set(listFiles(cwd, [":(glob)**/AGENTS.md"]));
  files.delete(AGENTS);
  for (const file of [...files].sort()) {
    const document = readDocument(cwd, file);
    if (document !== undefined) scoped.set(path.posix.dirname(file), document);
  }
  const directories = [...scoped.keys()];
  const result: SyncResult = { ok: false, errors: [], notes: [], bytes: 0 };
  if (directories.some((directory) => /[\r\n]/.test(directory))) {
    result.errors.push(
      "Rename directories containing line breaks before generating AGENTS.md routes.",
    );
    return result;
  }
  const eol = eolOf(original);
  const expected = renderBlock({
    pnpm: usesPnpm(cwd, agents.packageManager),
    clones: verify.clones === true,
    unused: verify.unused === true,
    directories,
    eol,
  });
  result.bytes = Buffer.byteLength(expected);
  if (result.bytes > MAX_BLOCK_BYTES) {
    result.errors.push(
      `${AGENTS}: Generated block is ${result.bytes} B (limit ${MAX_BLOCK_BYTES} B). Consolidate nested instruction files to shorten the route table.`,
    );
    return result;
  }
  const { block, headingEnd, malformed } = locate(original);
  if (malformed) {
    result.errors.push(
      `${AGENTS}: Expected one ordered pair of managed block markers. Repair the markers, then run od-harness agents sync.`,
    );
    return result;
  }
  const writes = new Map<string, string>();
  if (block) {
    const actual = original.slice(block.start, block.end);
    const bytes = Buffer.byteLength(actual);
    if (options.check && bytes > MAX_BLOCK_BYTES) {
      result.errors.push(
        `${AGENTS}:${block.line}: Managed block is ${bytes} B (limit ${MAX_BLOCK_BYTES} B). Run od-harness agents sync.`,
      );
    } else if (actual !== expected) {
      if (options.check) {
        const line = block.line + firstDifference(actual, expected);
        result.errors.push(
          `${AGENTS}:${line}: Managed block differs from the generated block. Run od-harness agents sync.`,
        );
      } else {
        writes.set(AGENTS, original.slice(0, block.start) + expected + original.slice(block.end));
      }
    }
  } else if (options.check) {
    result.errors.push(`${AGENTS}: Managed block is missing. Run od-harness agents sync.`);
  } else {
    writes.set(AGENTS, insertBlock(original, headingEnd, expected, eol));
  }
  for (const [directory, document] of [["", original] as const, ...scoped]) {
    const file = path.posix.join(directory, CLAUDE);
    const stub = `@${AGENTS}${eolOf(document)}`;
    const existing = readDocument(cwd, file);
    if (existing === stub) continue;
    const contents = existing?.trim();
    if (contents && contents !== `@${AGENTS}`) {
      result.errors.push(
        `${file}: Move existing instructions into the adjacent ${AGENTS}, then replace this file with @${AGENTS}.`,
      );
    } else if (options.check) {
      result.errors.push(
        `${file}: Expected the generated @${AGENTS} stub. Run od-harness agents sync.`,
      );
    } else {
      writes.set(file, stub);
    }
  }
  if (result.errors.length > 0) return result;
  for (const [file, text] of writes) {
    writeFileSync(path.join(cwd, file), text);
    result.notes.push(`Updated ${file}`);
  }
  result.ok = true;
  return result;
}
