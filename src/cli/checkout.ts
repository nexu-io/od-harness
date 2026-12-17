// A checkout of the base commit in a temporary directory, for the tools that analyse the base as a
// whole (knip in `unused`, Oxlint's configuration in `ratchet`), with the packages they need.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { childEnv } from "./child-env.ts";
import { EnvironmentError } from "./git.ts";

export interface Checkout {
  /** The directory that corresponds to `cwd` in the checked-out commit. */
  dir: string;
  /** The repository root of the checkout. */
  root: string;
  /** The repository root of the working tree. */
  top: string;
  cleanup(): void;
}

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: "pipe",
    ...(env ? { env } : {}),
  });
}

/**
 * Check `commit` out into a temporary directory without touching the repository: a temporary
 * index file is filled from the commit and written out with `checkout-index`. No hooks run and
 * Git LFS objects stay pointers.
 */
export function checkoutCommit(cwd: string, commit: string): Checkout {
  const top = git(cwd, ["rev-parse", "--show-toplevel"]).trim();
  const prefix = git(cwd, ["rev-parse", "--show-prefix"]).trim();
  const temp = mkdtempSync(path.join(tmpdir(), "od-harness-base-"));
  const root = path.join(temp, "tree");
  const env = childEnv({ GIT_INDEX_FILE: path.join(temp, "index"), GIT_LFS_SKIP_SMUDGE: "1" });
  const cleanup = (): void => rmSync(temp, { recursive: true, force: true });
  try {
    git(top, ["read-tree", commit], env);
    git(top, ["checkout-index", "--all", "--force", `--prefix=${root}/`], env);
  } catch (error) {
    cleanup();
    throw error;
  }
  return { dir: path.join(root, prefix), root, top, cleanup };
}

/** Directories (repository-relative, "" for the root) that hold a tracked package.json. */
function packageDirs(top: string): string[] {
  return git(top, ["ls-files", "-z", "--", ":(glob)**/package.json"])
    .split("\0")
    .filter(Boolean)
    .map((file) => path.posix.dirname(file))
    .map((dir) => (dir === "." ? "" : dir));
}

/**
 * Let the checkout resolve packages through the working tree's node_modules (CI installs only
 * the head): every directory with a package.json gets a link to its installed node_modules.
 * Returns the links.
 */
export function linkNodeModules(checkout: Pick<Checkout, "top" | "root">): string[] {
  const links: string[] = [];
  for (const dir of packageDirs(checkout.top)) {
    const installed = path.join(checkout.top, dir, "node_modules");
    const target = path.join(checkout.root, dir, "node_modules");
    if (!existsSync(installed) || !statSync(installed).isDirectory()) continue;
    if (!existsSync(path.dirname(target)) || existsSync(target)) continue;
    symlinkSync(installed, target, "junction");
    links.push(target);
  }
  return links;
}

/** Remove links made by linkNodeModules (the links only, never what they point to). */
export function unlinkNodeModules(links: string[]): void {
  for (const link of links) unlinkSync(link);
}

/** Installs the dependencies of a checkout (`dir` inside its `root`); returns what it ran. */
export type InstallDependencies = (dir: string, root: string) => string;

/**
 * Install a checkout's own dependencies from its lockfile, frozen and without lifecycle scripts:
 * the nearest package-lock.json (`npm ci`) or pnpm-lock.yaml (`pnpm install --frozen-lockfile`)
 * from `dir` up to `root`. Returns the command it ran.
 */
export function installFromLockfile(dir: string, root: string): string {
  for (let at = dir; ; at = path.dirname(at)) {
    const command: [string, string[]] | null = existsSync(path.join(at, "pnpm-lock.yaml"))
      ? ["pnpm", ["install", "--frozen-lockfile", "--ignore-scripts"]]
      : existsSync(path.join(at, "package-lock.json"))
        ? ["npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"]]
        : null;
    if (command) {
      const [bin, args] = command;
      const result = spawnSync(bin, args, {
        cwd: at,
        encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024,
      });
      const ran = `${bin} ${args.join(" ")}`;
      if (result.error || result.status !== 0) {
        const output = `${result.stderr ?? ""}${result.stdout ?? ""}`.trim().slice(-1500);
        throw new EnvironmentError(
          `\`${ran}\` failed (${result.error ? String(result.error) : `exit ${result.status}`}): ${output}`,
        );
      }
      return ran;
    }
    if (at === root || path.dirname(at) === at) break;
  }
  throw new EnvironmentError("it has no package-lock.json or pnpm-lock.yaml to install from");
}
