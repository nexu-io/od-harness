// od-harness size: file size budget. New non-test source files stay within 800 lines, tests and
// stylesheets within 1,500. Files that were already over budget are frozen at their current size
// in .harness/size-baseline.json and may only shrink.
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { compilePathPatterns } from "../plugin/utils/paths.ts";
import { HARNESS_CONFIG, readHarnessConfig } from "./config.ts";
import { errorCode } from "./fs-errors.ts";
import { EnvironmentError, UsageError, listFiles } from "./git.ts";

import { commandDocs, gateReport, type Outcome } from "./reporter.ts";

const SOURCE_LIMIT = 800;
const LARGE_LIMIT = 1500;
export const SIZE_BASELINE = ".harness/size-baseline.json";
const SIZE_DOCS = commandDocs("size");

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

export interface SizeResult extends Outcome {
  checked: number;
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
    throw new EnvironmentError(`${origin} is not valid JSON: ${String(error)}`);
  }
  const files =
    typeof parsed === "object" && parsed !== null ? (parsed as { files?: unknown }).files : null;
  if (typeof files !== "object" || files === null || Array.isArray(files)) {
    throw new EnvironmentError(`${origin} must look like {"files": {"path": lines}}`);
  }
  for (const [file, lines] of Object.entries(files)) {
    if (!Number.isInteger(lines) || (lines as number) < 0) {
      throw new EnvironmentError(`${origin}: "${file}" must map to a non-negative integer`);
    }
  }
  return { files: files as Record<string, number> };
}

export function formatSizeBaseline(baseline: SizeBaseline): string {
  const files = Object.fromEntries(
    Object.entries(baseline.files).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  return `${JSON.stringify({ files }, null, 2)}\n`;
}

/**
 * Classifies a path without following a symbolic link at its final component.
 */
function kindOf(cwd: string, file: string): "missing" | "file" | "other" {
  const abs = path.join(cwd, file);
  try {
    return lstatSync(abs).isFile() ? "file" : "other";
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return "missing";
    if (code === "ELOOP") return "other";
    throw error;
  }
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

  const ignored = compilePathPatterns(readHarnessConfig(cwd).sizeIgnore);
  const sizes = new Map<string, number>();
  for (const file of listFiles(cwd)) {
    if (!SOURCE_EXT.test(file) || ignored(file)) continue;
    // Only regular files count. Git also lists files deleted in the working tree but still in the
    // index, symbolic links (to a file or a directory) and submodules (directories).
    if (kindOf(cwd, file) !== "file") continue;
    sizes.set(file, countLines(readFileSync(path.join(cwd, file), "utf8")));
  }

  const { add, errors, findings } = gateReport(
    "size",
    "Use an owner-reviewed .harness/config.json size.ignore entry for files legitimately outside the budget.",
  );
  const notes: string[] = [];
  const next: SizeBaseline = { files: {} };
  const tighten = "Run `od-harness size --update` and commit .harness/size-baseline.json.";

  for (const [file, frozen] of Object.entries(baseline.files)) {
    const lines = sizes.get(file);
    const limit = limitFor(file);
    if (lines === undefined) {
      const kind = kindOf(cwd, file);
      const exists = kind !== "missing";
      const why = !exists
        ? "no longer exists"
        : kind === "file"
          ? `is excluded by ${HARNESS_CONFIG} (size.ignore)`
          : "is not a regular file (a symbolic link or a submodule), which size does not count";
      // A moved file keeps its frozen size only through `baseline move`; --update would drop it.
      const moved = exists
        ? ""
        : " If it was moved or renamed, run `od-harness baseline move <old path> <new path>` instead, so the frozen size moves with it.";
      if (options.update) notes.push(`${file}: removed from the baseline (the file ${why}).`);
      else
        add(
          "stale-baseline",
          file,
          `${file}: listed in ${SIZE_BASELINE} but the file ${why}. ${tighten}${moved}`,
          tighten + moved,
        );
    } else if (lines <= limit) {
      if (options.update) {
        notes.push(`${file}: back within budget (${lines}/${limit}); removed from the baseline.`);
      } else {
        add(
          "stale-baseline",
          file,
          `${file}: now ${lines} lines, within the ${limit}-line budget, but still listed in the baseline. ${tighten}`,
          tighten,
        );
      }
    } else if (lines > frozen) {
      add(
        "frozen-grew",
        file,
        `${file}: ${lines} lines, frozen at ${frozen} (budget ${limit}). This file is over budget and may only shrink. Fix: move the code you added (or more) into a new or existing module instead of growing this file. Do not raise the baseline.`,
      );
      next.files[file] = frozen;
    } else if (lines < frozen) {
      if (options.update) notes.push(`${file}: baseline tightened ${frozen} → ${lines}.`);
      else {
        add(
          "stale-baseline",
          file,
          `${file}: shrank to ${lines} lines but the baseline still allows ${frozen}. ${tighten}`,
          tighten,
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
    add(
      "over-budget",
      file,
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
  return { ok: errors.length === 0, checked: sizes.size, errors, notes, findings };
}
