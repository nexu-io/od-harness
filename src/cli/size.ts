// Size budgets are derived from regular source blobs at the comparison commit.
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { compilePathPatterns } from "../plugin/utils/paths.ts";
import { childEnv, inCI } from "./child-env.ts";
import { readHarnessConfig } from "./config.ts";
import type { Diagnostic, GateOutcome } from "./diagnostic.ts";
import { errorCode } from "./fs-errors.ts";
import {
  EnvironmentError,
  UsageError,
  listFiles,
  mergeBase,
  movesSince,
  regularBlobsAt,
  readBlob,
  resolveRef,
} from "./git.ts";
import { existsExactly } from "./moves.ts";
import { readVerifyConfig, verifyBase } from "./verify-config.ts";

const SOURCE_LIMIT = 800;
const LARGE_LIMIT = 1500;
const SIZE_DOCS = "https://github.com/nexu-io/od-harness/blob/main/docs/size.md";

const SOURCE_EXT = /\.(?:[cm]?[jt]sx?|css)$/;
const LARGE_FILE = /(?:^|\/)__tests__\/|\.(?:test|spec)\.[^/]*$|\.css$/;

export interface SizeOptions {
  cwd: string;
  base?: string | undefined;
  mergeBase?: string | undefined;
}

export interface SizeResult extends GateOutcome {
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

/**
 * Classifies a path without following a symbolic link at its final component.
 */
function regularFile(cwd: string, file: string): boolean {
  const abs = path.join(cwd, file);
  try {
    return lstatSync(abs).isFile();
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") return false;
    throw error;
  }
}

export function resolveSizeRef(cwd: string, ref: string): string {
  // Older gates.yml revisions export the literal HEAD when the event has no base.
  if (!ref.trim() || (ref === "HEAD" && childEnv({}).HARNESS_BASE_REF === "HEAD")) {
    throw new EnvironmentError(
      "No event base commit was supplied. Fetch the intended base and pass its SHA with --base.",
    );
  }
  return resolveRef(cwd, ref);
}

function comparisonCommit({ cwd, base, mergeBase: localBase }: SizeOptions): string {
  if (base !== undefined && localBase !== undefined)
    throw new UsageError("use --base or --merge-base, not both");
  if (localBase !== undefined) return mergeBase(cwd, localBase);
  const ref = base ?? childEnv({}).HARNESS_BASE_REF;
  if (ref === undefined) {
    if (inCI())
      throw new EnvironmentError(
        "Size requires a comparison commit in CI. Fetch the base and pass --base <ref>.",
      );
    return verifyBase(cwd, undefined, readVerifyConfig(cwd).base);
  }
  const commit = resolveSizeRef(cwd, ref);
  mergeBase(cwd, commit); // Require shared history even for a direct comparison.
  return commit;
}

export function runSize(options: SizeOptions): SizeResult {
  const { cwd } = options;
  const ignored = compilePathPatterns(readHarnessConfig(cwd).sizeIgnore);
  const commit = comparisonCommit(options);
  const counted = (file: string): boolean => SOURCE_EXT.test(file) && !ignored(file);
  const blobs = regularBlobsAt(cwd, commit);
  let moves: Map<string, string> | undefined;
  const diagnostics: Diagnostic[] = [];
  const errors: string[] = [];
  let checked = 0;
  for (const file of new Set(listFiles(cwd))) {
    if (!counted(file) || !regularFile(cwd, file)) continue;
    checked++;
    const lines = countLines(readFileSync(path.join(cwd, file), "utf8"));
    const limit = limitFor(file);
    if (lines <= SOURCE_LIMIT) continue;
    let from = file;
    if (!blobs.has(file)) {
      moves ??= movesSince(cwd, commit);
      const old = moves.get(file);
      if (old !== undefined && !existsExactly(cwd, old)) from = old;
    }
    if (lines <= limit && limitFor(from) >= limit) continue;
    const blob = counted(from) ? blobs.get(from) : undefined;
    const before = blob === undefined ? 0 : countLines(readBlob(cwd, blob));
    const ceiling = before > limitFor(from) ? before : limit;
    if (lines <= ceiling) continue;
    const message =
      ceiling === limit
        ? `${lines} lines, over the ${limit}-line budget.`
        : `${lines} lines, up from ${before} in ${from} at ${commit.slice(0, 12)} (budget ${limit}).`;
    const fix = `Move code into smaller modules. Keep this file at or below ${ceiling} lines.`;
    errors.push(`${file}: ${message} Fix: ${fix}`);
    diagnostics.push({
      file,
      line: ceiling + 1,
      kind: "size-limit",
      message,
      fix,
      docs: SIZE_DOCS,
    });
  }
  if (errors.length > 0) errors.push(`See ${SIZE_DOCS}`);
  return { ok: errors.length === 0, checked, errors, diagnostics, notes: [] };
}
