import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  type Stats,
} from "node:fs";
import path from "node:path";
import { compilePathPatterns } from "../../plugin/utils/paths.ts";
import { HARNESS_CONFIG, HarnessConfigError } from "../config.ts";
import { EnvironmentError } from "../git.ts";

export const AGENTS = "AGENTS.md";
export const CLAUDE = "CLAUDE.md";
export const CLAUDE_IMPORT: string = `@${AGENTS}`;

const DOCUMENT = /(?:^|\/)(?:AGENTS|CLAUDE)\.md$|^\.(?:agents|claude)\/skills\/.+\/SKILL\.md$/;

export function instructionFiles(files: string[], excluded: (file: string) => boolean): string[] {
  return [...new Set(files.filter((file) => DOCUMENT.test(file) && !excluded(file)))].toSorted();
}

export function agentExclusion(agents: Record<string, unknown>): (file: string) => boolean {
  const exclude = agents.exclude;
  if (exclude === undefined) return () => false;
  if (!Array.isArray(exclude) || !exclude.every((pattern) => typeof pattern === "string")) {
    throw new HarnessConfigError(
      `${HARNESS_CONFIG}: agents.exclude must be an array of path globs.`,
    );
  }
  return compilePathPatterns(exclude);
}

export function fileInfo(target: string): Stats | undefined {
  try {
    return lstatSync(target, { throwIfNoEntry: false });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
    return undefined;
  }
}

export function repositoryRoot(cwd: string): string {
  const result = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new EnvironmentError("Run this check in a Git working tree.");
  return realpathSync(result.stdout.trimEnd());
}

export function readDocument(root: string, file: string): string | undefined {
  const target = path.join(root, file);
  const stat = fileInfo(target);
  if (!stat) return undefined;
  if (stat.isSymbolicLink() && path.posix.basename(file) === CLAUDE) {
    throw new EnvironmentError(
      `${file}: Replace the symlink with a file containing @${AGENTS}, then run od-harness agents sync.`,
    );
  }
  if (!stat.isFile() || realpathSync(target) !== target) {
    throw new EnvironmentError(`${file} must be a regular file inside the repository.`);
  }
  const bytes = readFileSync(target);
  const text = bytes.toString("utf8");
  if (!bytes.equals(Buffer.from(text))) throw new EnvironmentError(`${file} must be UTF-8.`);
  return text;
}

export function exactPathExists(cwd: string): (file: string) => boolean {
  const entries = new Map<string, Set<string>>();
  return (file) => {
    if (!existsSync(path.join(cwd, file))) return false;
    let directory = cwd;
    for (const name of file.split("/").filter((part) => part && part !== ".")) {
      let listed = entries.get(directory);
      if (listed === undefined) {
        listed = new Set(readdirSync(directory));
        entries.set(directory, listed);
      }
      if (!listed.has(name)) return false;
      directory = path.join(directory, name);
    }
    return true;
  };
}

export function ancestors(file: string): string[] {
  const parents: string[] = [];
  for (
    let directory = path.posix.dirname(file);
    directory !== ".";
    directory = path.posix.dirname(directory)
  ) {
    parents.push(directory);
  }
  return [...parents, "."];
}

export function objectSetting(value: unknown, name: string): Record<string, unknown> {
  if (value === undefined) return {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new HarnessConfigError(`${HARNESS_CONFIG}: ${name} must be an object.`);
  }
  return value as Record<string, unknown>;
}

export function readPackage(root: string, file: string): Record<string, unknown> {
  const contents = readFileSync(path.join(root, file), "utf8");
  let value: unknown;
  try {
    value = JSON.parse(contents);
  } catch {
    throw new EnvironmentError(`${file} is not valid JSON.`);
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new EnvironmentError(`${file} must be a JSON object.`);
  }
  return value as Record<string, unknown>;
}
