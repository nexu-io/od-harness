import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { hookEnv } from "../../cli/child-env.ts";
import { HARNESS_CONFIG, readHarnessHooks, type HarnessHooks } from "../../cli/config.ts";
import { DEFAULT_CONFIG_INTEGRATION_BRANCHES } from "../rules/data.ts";
import type { HookConfig, NormalizedHookInput } from "../types.ts";
import { canonicalPath, type HookIO } from "./io.ts";

export interface Repository {
  readonly root: string;
  readonly projectRoot: string;
  readonly config: HarnessHooks;
}

export function worktreePolicy(project: HookConfig, worktree: HookConfig): HookConfig {
  return {
    // The project that installed the hook owns the mode for the whole session.
    mode: project.mode ?? "enforce",
    kubeWriteContexts: (project.kubeWriteContexts ?? []).filter((name) =>
      worktree.kubeWriteContexts?.includes(name),
    ),
    denyFiles: [...new Set([...(project.denyFiles ?? []), ...(worktree.denyFiles ?? [])])],
    attributionMarkers: [
      ...new Set([...(project.attributionMarkers ?? []), ...(worktree.attributionMarkers ?? [])]),
    ],
    gateFiles: [...new Set([...(project.gateFiles ?? []), ...(worktree.gateFiles ?? [])])],
    secretIgnorePaths: (project.secretIgnorePaths ?? []).filter((pattern) =>
      worktree.secretIgnorePaths?.includes(pattern),
    ),
    integrationBranches: [
      ...new Set([
        ...(project.integrationBranches ?? DEFAULT_CONFIG_INTEGRATION_BRANCHES),
        ...(worktree.integrationBranches ?? DEFAULT_CONFIG_INTEGRATION_BRANCHES),
      ]),
    ],
  };
}

interface Repositories {
  readonly cwd: string;
  readonly project: Repository;
  readonly active: Repository;
  readonly notice: string | undefined;
}

function top(io: HookIO, cwd: string): string | null {
  const root = io.git(cwd, ["rev-parse", "--show-toplevel"], 128);
  if (root === null) return null;
  const directory = root.replace(/\r?\n$/, "");
  if (!path.isAbsolute(directory)) throw new Error("Git returned an invalid repository root");
  return realpathSync.native(directory);
}

// Exit 128 also means an ordinary directory outside any checkout. Only fall back
// to the launch project after ruling out a registered worktree, even if its .git
// pointer is damaged or missing.
function checkOutsideWorktrees(io: HookIO, project: string, cwd: string): void {
  const list = io.git(project, ["worktree", "list", "--porcelain", "-z"]);
  if (!list?.startsWith("worktree ") || !list.endsWith("\0\0")) {
    throw new Error("Git worktrees could not be resolved");
  }
  for (const entry of list.slice(0, -2).split("\0\0")) {
    const directory = entry.split("\0", 1)[0]?.slice("worktree ".length);
    if (!entry.startsWith("worktree ") || !directory || !path.isAbsolute(directory)) {
      throw new Error("Git returned an invalid worktree path");
    }
    // Git may list a Windows short path even though cwd has already been expanded.
    const root = canonicalPath(directory);
    if (path.relative(root, cwd) === "" || inside(root, cwd) !== null) {
      throw new Error("NOT VERIFIED: Git could not resolve the worktree root");
    }
  }
}

function hookConfig(io: HookIO, root: string): HarnessHooks {
  return readHarnessHooks(root, () => {
    // The index alone misses staged deletions. An unborn branch has only an index.
    const head = io.git(root, ["rev-parse", "--verify", "--quiet", "HEAD"], 1);
    const tree = head === null ? [] : [`--with-tree=${head.trim()}`];
    const files = io.git(root, ["ls-files", "-z", ...tree, "--", HARNESS_CONFIG]);
    return files !== "";
  });
}

function commonGitDir(io: HookIO, cwd: string): string {
  const dir = io.git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (dir === null) throw new Error("Git common directory could not be resolved");
  return realpathSync.native(dir.trimEnd());
}

export function repositories(
  input: NormalizedHookInput,
  processCwd: string,
  io: HookIO,
): Repositories {
  if (input.cwd && !path.isAbsolute(input.cwd)) throw new Error("hook cwd must be absolute");
  const cwd = canonicalPath(input.cwd || processCwd);
  const cwdExists = statSync(cwd, { throwIfNoEntry: false })?.isDirectory() === true;
  const cwdRoot = cwdExists ? top(io, cwd) : null;
  let root: string;
  let linked: string | null = null;
  let notice: string | undefined;
  if (input.agent === "cc") {
    const { claudeProjectDir: projectDir } = hookEnv();
    if (!projectDir || !path.isAbsolute(projectDir)) {
      throw new Error("CLAUDE_PROJECT_DIR must be an absolute path");
    }
    root = realpathSync.native(projectDir);
    // The session usually runs at the project root; that Git process already answered then.
    const rootTop = cwdExists && cwd === root ? cwdRoot : top(io, root);
    if (rootTop !== root) throw new Error("Start Claude Code from the repository root");
    if (cwdExists && cwdRoot === null) checkOutsideWorktrees(io, root, cwd);
    if (cwdRoot && cwdRoot !== root && commonGitDir(io, cwdRoot) === commonGitDir(io, root)) {
      linked = cwdRoot;
      notice =
        "Claude Code is using a linked worktree. Its harness version may differ from the project installation.";
    }
  } else {
    const hookDir = realpathSync.native(processCwd);
    const agyRoot =
      input.agent === "agy" && path.basename(hookDir) === ".agents" ? path.dirname(hookDir) : null;
    const resolved = agyRoot ?? cwdRoot ?? (!cwdExists ? top(io, hookDir) : null);
    if (!resolved) throw new Error("Git repository root could not be resolved");
    root = resolved;
    if (agyRoot && top(io, agyRoot) !== agyRoot) {
      throw new Error("Antigravity hook directory is outside the repository root");
    }
    if (agyRoot && agyRoot !== cwdRoot) {
      notice =
        "Antigravity's hook directory and session directory refer to different roots. Using the hook directory's repository.";
    }
  }
  // PostToolUse must still record edits when the tool itself removed the config.
  const config = (dir: string) =>
    input.event === "post-tool" ? readHarnessHooks(dir) : hookConfig(io, dir);
  const project = { root, projectRoot: root, config: config(root) };
  const active = linked ? { root: linked, projectRoot: root, config: config(linked) } : project;
  return { cwd, project, active, notice };
}

export function knownWorktree(
  io: HookIO,
  project: Repository,
  root: string,
): Repository | undefined {
  const resolved = top(io, root);
  if (resolved === null)
    throw new Error("NOT VERIFIED: Git could not resolve the linked worktree root");
  if (resolved !== root || commonGitDir(io, root) !== commonGitDir(io, project.root))
    return undefined;
  const config = hookConfig(io, root);
  return {
    root,
    projectRoot: project.root,
    config: { ...config, ...worktreePolicy(project.config, config) },
  };
}

export function inside(root: string, file: string): string | null {
  const relative = path.relative(root, file);
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return null;
  }
  return relative.split(path.sep).join("/");
}

export function canonicalFile(cwd: string, file: string): string {
  return canonicalPath(path.resolve(cwd, file.replaceAll("\\", "/")));
}
