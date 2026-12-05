import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { UsageError } from "./git.ts";

export const CODEX_HOOKS = ".codex/hooks.json";
export const HARNESS_PACKAGE = "@opendesignai/harness";

export function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function projectRoot(cwd: string): string {
  const result = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new UsageError("run this command in a Git working tree");
  return realpathSync(result.stdout.replace(/\r?\n$/, ""));
}

export function readProjectFile(root: string, file: string): string | undefined {
  try {
    return readFileSync(path.join(root, file), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new UsageError(`cannot read ${file}`);
  }
}

export function parseProjectJson(content: string, file: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(content.replace(/^\uFEFF/, ""));
  } catch {
    throw new UsageError(`${file} must contain valid JSON`);
  }
  const object = record(value);
  if (!object) throw new UsageError(`${file} must contain a JSON object`);
  return object;
}
