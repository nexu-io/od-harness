import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { HARNESS_CONFIG, HarnessConfigError, readHarnessSettings } from "../config.ts";
import { listFiles } from "../git.ts";
import {
  AGENTS,
  CLAUDE,
  CLAUDE_IMPORT,
  agentExclusion,
  objectSetting,
  readDocument,
  readPackage,
  repositoryRoot,
} from "./files.ts";
import { locateManagedBlock, normalizeEol } from "./markdown.ts";
import { renderBlock } from "./template.ts";

const MAX_BLOCK_BYTES = 2_048;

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
    throw new HarnessConfigError(`${HARNESS_CONFIG}: agents.packageManager must be npm or pnpm.`);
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
  const excluded = agentExclusion(agents);
  const verify = objectSetting(settings.verify, "verify");
  const original = readDocument(cwd, AGENTS) ?? "";
  const scoped = new Map<string, string>();
  const files = new Set(listFiles(cwd, [":(glob)**/AGENTS.md"]));
  files.delete(AGENTS);
  for (const file of [...files].toSorted()) {
    if (excluded(file)) continue;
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
  result.bytes = Buffer.byteLength(normalizeEol(expected));
  if (result.bytes > MAX_BLOCK_BYTES) {
    result.errors.push(
      `${AGENTS}: Generated block is ${result.bytes} B (limit ${MAX_BLOCK_BYTES} B). Consolidate nested instruction files to shorten the route table.`,
    );
    return result;
  }
  const { block, headingEnd, malformed } = locateManagedBlock(original);
  if (malformed) {
    result.errors.push(
      `${AGENTS}: Expected one ordered pair of managed block markers. Repair the markers, then run od-harness agents sync.`,
    );
    return result;
  }
  const writes = new Map<string, string>();
  if (block) {
    const actual = original.slice(block.start, block.end);
    const normalized = normalizeEol(actual);
    const generated = normalizeEol(expected);
    const bytes = Buffer.byteLength(normalized);
    if (options.check && bytes > MAX_BLOCK_BYTES) {
      result.errors.push(
        `${AGENTS}:${block.line}: Managed block is ${bytes} B (limit ${MAX_BLOCK_BYTES} B). Run od-harness agents sync.`,
      );
    } else if (normalized !== generated) {
      if (options.check) {
        const line = block.line + firstDifference(normalized, generated);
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
    if (excluded(file) || excluded(path.posix.join(directory, AGENTS))) continue;
    const stub = `${CLAUDE_IMPORT}${eolOf(document)}`;
    const existing = readDocument(cwd, file);
    if (existing !== undefined && normalizeEol(existing) === normalizeEol(stub)) continue;
    const contents = existing?.trim();
    if (contents && contents !== CLAUDE_IMPORT) {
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
