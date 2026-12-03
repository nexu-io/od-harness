// od-harness size: file size budget. New non-test source files stay within 800 lines, tests and
// stylesheets within 1,500. Files that were already over budget are frozen at their current size
// in .harness/size-baseline.json and may only shrink.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { compilePathPatterns } from "../plugin/utils/paths.ts";
import { UsageError, listFiles } from "./git.ts";

const SOURCE_LIMIT = 800;
const LARGE_LIMIT = 1500;
export const SIZE_BASELINE = ".harness/size-baseline.json";
const HARNESS_CONFIG = ".harness/config.json";
const SIZE_DOCS = "https://github.com/nexu-io/od-harness/blob/main/docs/size.md";

const SOURCE_EXT = /\.(?:[cm]?[jt]sx?|css)$/;
const LARGE_FILE = /(?:^|\/)__tests__\/|\.(?:test|spec)\.[^/]*$|\.css$/;

export interface SizeBaseline {
  files: Record<string, number>;
}

export interface SizeOptions {
  cwd: string;
  update?: boolean;
  init?: boolean;
}

export interface SizeResult {
  ok: boolean;
  checked: number;
  errors: string[];
  notes: string[];
}

export function countLines(text: string): number {
  if (text.length === 0) return 0;
  let lines = 0;
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) lines++;
  return text.endsWith("\n") ? lines : lines + 1;
}

export function limitFor(file: string): number {
  return LARGE_FILE.test(file) ? LARGE_LIMIT : SOURCE_LIMIT;
}

export function readSizeBaseline(text: string, origin: string): SizeBaseline {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new UsageError(`${origin} is not valid JSON: ${String(error)}`);
  }
  const files = (parsed as { files?: unknown }).files;
  if (typeof files !== "object" || files === null || Array.isArray(files)) {
    throw new UsageError(`${origin} must look like {"files": {"path": lines}}`);
  }
  for (const [file, lines] of Object.entries(files)) {
    if (!Number.isInteger(lines) || (lines as number) < 0) {
      throw new UsageError(`${origin}: "${file}" must map to a non-negative integer`);
    }
  }
  return { files: files as Record<string, number> };
}

function formatSizeBaseline(baseline: SizeBaseline): string {
  const files = Object.fromEntries(
    Object.entries(baseline.files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  return `${JSON.stringify({ files }, null, 2)}\n`;
}

function readIgnore(cwd: string): (file: string) => boolean {
  const configPath = path.join(cwd, HARNESS_CONFIG);
  if (!existsSync(configPath)) return () => false;
  let config: { size?: { ignore?: unknown } } | null;
  try {
    config = JSON.parse(readFileSync(configPath, "utf8")) as typeof config;
  } catch (error) {
    throw new UsageError(
      `${HARNESS_CONFIG} is not valid JSON (${String(error)}). Expected {"size": {"ignore": ["path/pattern/**"]}}.`,
    );
  }
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    throw new UsageError(
      `${HARNESS_CONFIG} must be a JSON object, for example {"size": {"ignore": []}}.`,
    );
  }
  const ignore = config.size?.ignore ?? [];
  if (!Array.isArray(ignore) || !ignore.every((p) => typeof p === "string")) {
    throw new UsageError(`${HARNESS_CONFIG}: size.ignore must be an array of path patterns`);
  }
  return compilePathPatterns(ignore);
}

export function runSize(options: SizeOptions): SizeResult {
  const { cwd } = options;
  const baselinePath = path.join(cwd, SIZE_BASELINE);
  const hasBaseline = existsSync(baselinePath);
  if (options.init && hasBaseline) {
    throw new UsageError(
      `${SIZE_BASELINE} already exists. --init only creates the first baseline; use --update to tighten it.`,
    );
  }
  const baseline: SizeBaseline = hasBaseline
    ? readSizeBaseline(readFileSync(baselinePath, "utf8"), SIZE_BASELINE)
    : { files: {} };

  const ignored = readIgnore(cwd);
  const sizes = new Map<string, number>();
  for (const file of listFiles(cwd)) {
    if (!SOURCE_EXT.test(file) || ignored(file)) continue;
    const abs = path.join(cwd, file);
    if (!existsSync(abs)) continue; // deleted in the working tree but still in the index
    sizes.set(file, countLines(readFileSync(abs, "utf8")));
  }

  const errors: string[] = [];
  const notes: string[] = [];
  const next: SizeBaseline = { files: {} };
  const tighten = "Run `od-harness size --update` and commit .harness/size-baseline.json.";

  for (const [file, frozen] of Object.entries(baseline.files)) {
    const lines = sizes.get(file);
    const limit = limitFor(file);
    if (lines === undefined) {
      const why = existsSync(path.join(cwd, file))
        ? `is excluded by ${HARNESS_CONFIG} (size.ignore)`
        : "no longer exists";
      if (options.update) notes.push(`${file}: removed from the baseline (the file ${why}).`);
      else errors.push(`${file}: listed in ${SIZE_BASELINE} but the file ${why}. ${tighten}`);
    } else if (lines <= limit) {
      if (options.update) {
        notes.push(`${file}: back within budget (${lines}/${limit}); removed from the baseline.`);
      } else {
        errors.push(
          `${file}: now ${lines} lines, within the ${limit}-line budget, but still listed in the baseline. ${tighten}`,
        );
      }
    } else if (lines > frozen) {
      errors.push(
        `${file}: ${lines} lines, frozen at ${frozen} (budget ${limit}). This file is over budget and may only shrink. Fix: move the code you added (or more) into a new or existing module instead of growing this file. Do not raise the baseline.`,
      );
      next.files[file] = frozen;
    } else if (lines < frozen) {
      if (options.update) notes.push(`${file}: baseline tightened ${frozen} → ${lines}.`);
      else {
        errors.push(
          `${file}: shrank to ${lines} lines but the baseline still allows ${frozen}. ${tighten}`,
        );
      }
      next.files[file] = options.update ? lines : frozen;
    } else {
      next.files[file] = frozen;
    }
  }

  for (const [file, lines] of sizes) {
    const limit = limitFor(file);
    if (lines <= limit || file in baseline.files) continue;
    if (options.init) {
      next.files[file] = lines;
      notes.push(`${file}: frozen at ${lines} lines (budget ${limit}).`);
      continue;
    }
    const kind = limit === LARGE_LIMIT ? "tests and stylesheets" : "source files";
    errors.push(
      `${file}: ${lines} lines, over the ${limit}-line budget for ${kind}. Fix: split it into smaller modules by responsibility (keep each under ${limit} lines). New files cannot be added to the baseline; only files that were over budget when the repository adopted od-harness are frozen there.`,
    );
  }

  const write = (options.update && hasBaseline) || options.init;
  if (write) {
    if (Object.keys(next.files).length === 0 && options.update) {
      notes.push(`${SIZE_BASELINE} is now empty; every file is within budget.`);
    }
    mkdirSync(path.dirname(baselinePath), { recursive: true });
    writeFileSync(baselinePath, formatSizeBaseline(next));
  }

  if (errors.length > 0) errors.push(`See ${SIZE_DOCS}`);
  return { ok: errors.length === 0, checked: sizes.size, errors, notes };
}
