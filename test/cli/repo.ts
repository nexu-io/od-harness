// Throwaway git repositories for CLI tests.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export interface TempRepo {
  dir: string;
  write(file: string, content: string): void;
  remove(file: string): void;
  /** `git mv`, creating the parent directory of the destination first. */
  move(from: string, to: string): void;
  /** `git add -A` for these paths (stages new, changed and deleted files). */
  stage(...paths: string[]): void;
  /** Any git command in the repository; returns its trimmed output. */
  git(...args: string[]): string;
  commit(message?: string): string;
  cleanup(): void;
}

export function lines(count: number): string {
  return Array.from({ length: count }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n";
}

export function createRepo(template?: TempRepo): TempRepo {
  const dir = mkdtempSync(path.join(realpathSync.native(tmpdir()), "od-harness-cli-"));
  const git = (...args: string[]): string =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  if (template) {
    cpSync(template.dir, dir, { recursive: true });
  } else {
    git("init", "-q", "-b", "main");
    git("config", "user.email", "test@example.invalid");
    git("config", "user.name", "test");
    git("config", "commit.gpgsign", "false");
  }
  return {
    dir,
    write(file, content) {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      writeFileSync(path.join(dir, file), content);
    },
    remove(file) {
      rmSync(path.join(dir, file));
    },
    move(from, to) {
      mkdirSync(path.dirname(path.join(dir, to)), { recursive: true });
      git("mv", from, to);
    },
    stage(...paths) {
      git("add", "-A", "--", ...paths);
    },
    git,
    commit(message = "commit") {
      git("add", "-A");
      git("commit", "-q", "--allow-empty", "-m", message);
      return git("rev-parse", "HEAD");
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}
