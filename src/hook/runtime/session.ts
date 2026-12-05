import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { hookEnv } from "../../cli/child-env.ts";
import type { HookOutcome, NormalizedHookInput, PlatformKind } from "../types.ts";
import { analyzeShellCommand } from "../shell/expand.ts";
import { changesFingerprint, worktreeFingerprint } from "./fingerprints.ts";
import { type HookIO, readOptional } from "./io.ts";
import { lintEditedFile } from "./lint.ts";
import { changedProtected, protectedSnapshot } from "./protected.ts";
import { canonicalFile, inside, knownWorktree, type Repository } from "./repository.ts";
import { repoState, updateState } from "./state.ts";

const ALLOW: HookOutcome = { decision: "allow" };

export function advisory(notice: string): HookOutcome {
  return { decision: "allow-with-notice", notice, ruleId: "hook-runtime" };
}

function pendingKey(input: NormalizedHookInput): string {
  return createHash("sha256")
    .update(input.toolUseId ?? input.command ?? "")
    .digest("hex");
}

export async function beforeShell(
  io: HookIO,
  input: NormalizedHookInput,
  repos: readonly Repository[],
  platform: PlatformKind,
): Promise<void> {
  if (!input.sessionId) return;
  await updateState(io, input.agent, input.sessionId, (state) => {
    state.pending[pendingKey(input)] = repos.map((repo) => ({
      root: repo.root,
      worktree: worktreeFingerprint(io, repo.root),
      files: protectedSnapshot(io, repo, platform),
    }));
  });
}

function managedBaselineChanges(input: NormalizedHookInput): ReadonlySet<string> {
  if (!input.command) return new Set();
  const analysis = analyzeShellCommand(input.command, input.cwd);
  if (
    analysis.opaqueSegments.length ||
    analysis.writeTargets.length ||
    analysis.pipesToInterpreter.length
  ) {
    return new Set();
  }
  const commands = analysis.commands.filter(
    (command) => command.name !== "npm" && command.name !== "pnpm" && command.name !== "yarn",
  );
  const [command] = commands;
  if (
    commands.length !== 1 ||
    !command ||
    command.rawCommand.trim() !== input.command.trim() ||
    analysis.envAssignments.length > 0 ||
    command.cwdUnknown
  )
    return new Set();
  const args = command.args.map((arg) => arg.value);
  if (command.name === "oxlint" && args.includes("--prune-suppressions")) {
    return new Set(["oxlint-suppressions.json"]);
  }
  if (command.name === "od-harness" && args[0] === "size" && args.includes("--update")) {
    return new Set([".harness/size-baseline.json"]);
  }
  if (command.name === "od-harness" && args[0] === "baseline" && args[1] === "move") {
    return new Set(["oxlint-suppressions.json", ".harness/size-baseline.json"]);
  }
  return new Set();
}

function protectedNotice(files: readonly string[]): string {
  return `A shell command changed protected files:\n${files.map((file) => `- ${file}`).join("\n")}\nRestore tracked files from the index with git restore -- <file> (equivalent to git checkout -- <file>). Ask a maintainer to restore installed harness files or Git metadata.`;
}

function isPostToolError(input: NormalizedHookInput): boolean {
  return input.toolError !== null && input.toolError.length > 0;
}

export async function afterTool(
  io: HookIO,
  input: NormalizedHookInput,
  repos: readonly Repository[],
  active: Repository,
  platform: PlatformKind,
  notice: string | undefined,
): Promise<HookOutcome> {
  if (input.command === null && input.editTargets.length === 0)
    return notice ? advisory(notice) : ALLOW;
  if (!input.sessionId) throw new Error("PostToolUse payload is missing the session identifier");
  const messages = notice ? [notice] : [];
  const lintTargets: { root: string; file: string }[] = [];
  await updateState(io, input.agent, input.sessionId, (state) => {
    const key = pendingKey(input);
    const pending = Object.hasOwn(state.pending, key) ? state.pending[key] : undefined;
    delete state.pending[key];
    if (input.command !== null && pending) {
      const managed = managedBaselineChanges(input);
      const touched: string[] = [];
      for (const before of pending) {
        const project = repos.find(({ root }) => root === active.projectRoot);
        const repo =
          repos.find(({ root }) => root === before.root) ??
          (input.agent === "cc" && project ? knownWorktree(io, project, before.root) : undefined);
        if (!repo) continue;
        const entry = repoState(state, repo.root, repo.projectRoot);
        const after = protectedSnapshot(io, repo, platform);
        const changed = changedProtected(before.files, after);
        for (const file of changed) {
          if (managed.has(file)) continue;
          if (!Object.hasOwn(entry.protectedChanges, file)) {
            Object.defineProperty(entry.protectedChanges, file, {
              enumerable: true,
              configurable: true,
              writable: true,
              value: before.files[file] ?? null,
            });
          }
        }
        for (const [file, original] of Object.entries(entry.protectedChanges)) {
          if (after[file]?.hash === original?.hash) delete entry.protectedChanges[file];
        }
        touched.push(...changed.filter((file) => Object.hasOwn(entry.protectedChanges, file)));
        if (Object.keys(entry.protectedChanges).length === 0) entry.protectionBlocked = false;
        entry.dirty ||= before.worktree !== worktreeFingerprint(io, repo.root);
      }
      if (touched.length > 0) messages.push(protectedNotice([...new Set(touched)]));
    }

    if (input.editTargets.length > 0 && !isPostToolError(input)) {
      for (const repo of repos) {
        const files = new Set(
          input.editTargets.flatMap(({ path: file }) => {
            const rel = inside(repo.root, canonicalFile(input.cwd, file));
            return rel === null ? [] : [rel];
          }),
        );
        if (files.size === 0) continue;
        const entry = repoState(state, repo.root, repo.projectRoot);
        entry.dirty = true;
        for (const file of files) {
          if (input.agent === "agy") {
            const dir = path.posix.dirname(file);
            if (!entry.notifiedDirectories.includes(dir)) {
              entry.notifiedDirectories.push(dir);
              const instructions = path.join(repo.root, dir, "AGENTS.md");
              if (existsSync(instructions)) {
                messages.push(
                  `Read ${path.posix.join(dir, "AGENTS.md")} before editing in this directory again.`,
                );
              }
            }
          }
          lintTargets.push({ root: repo.root, file });
        }
      }
    }
    if (input.command !== null && !pending) {
      messages.push(
        "Shell pre-tool snapshot is missing. Protected file changes could not be checked.",
      );
      repoState(state, active.root, active.projectRoot).dirty = true;
    }
  });
  for (const { root, file } of lintTargets) {
    try {
      messages.push(...(await lintEditedFile(io, root, file)));
    } catch (error) {
      messages.push(error instanceof Error ? error.message : "Single-file lint could not complete");
    }
  }
  const feedback = messages.join("\n");
  if (!feedback) return ALLOW;
  if (input.agent === "agy" && input.toolResult !== null) {
    return { decision: "overwrite-result", overwriteResult: `${input.toolResult}\n\n${feedback}` };
  }
  if (input.agent === "agy") {
    await updateState(io, input.agent, input.sessionId, (state) => {
      state.pendingNotice = feedback;
    });
  }
  return advisory(feedback);
}

async function runStopCheck(
  io: HookIO,
  repo: Repository,
  fingerprint: string,
  entry: ReturnType<typeof repoState>,
): Promise<HookOutcome> {
  const command = repo.config.stopCommand;
  if (!command) return ALLOW;
  let checked = entry.checked;
  if (checked?.fingerprint === fingerprint && checked.status !== 2) {
    if (checked.status === 0) entry.dirty = false;
    return checked.status === 0 ? ALLOW : advisory(checked.notice);
  }
  const [executable, ...args] = command;
  const result = await io.command(repo.root, executable, args, 128 * 1024);
  const detail = [result.stdout.trim(), result.stderr.trim()]
    .filter(Boolean)
    .join("\n")
    .slice(-4000);
  const status = result.status === 0 || result.status === 1 ? result.status : 2;
  const notice =
    status === 1
      ? `The od-harness Stop check failed. Fix the reported issues before finishing.\n${detail}`
      : `The od-harness Stop check could not run (exit ${result.status}).\n${detail}`;
  checked = { fingerprint, status, notice };
  entry.checked = checked;
  if (status === 0) {
    entry.dirty = false;
    return ALLOW;
  }
  if (status === 2) return advisory(notice);
  return { decision: "block", reason: notice };
}

export async function stop(
  io: HookIO,
  input: NormalizedHookInput,
  project: Repository,
  repos: readonly Repository[],
  platform: PlatformKind,
): Promise<HookOutcome> {
  if (!input.sessionId) return ALLOW;
  if (
    input.agent === "agy" &&
    (input.terminationReason !== "NO_TOOL_CALL" || input.fullyIdle !== true)
  ) {
    return ALLOW;
  }
  const outcome = await updateState(
    io,
    input.agent,
    input.sessionId,
    async (state) => {
      const messages: string[] = [];
      const round = input.stopRound
        ? createHash("sha256").update(input.stopRound).digest("hex")
        : undefined;
      const progress = (state.stopProgress[project.root] ??= { blocks: 0 });
      if (!input.stopHookActive && round && progress.round !== round) {
        progress.round = round;
        progress.blocks = 0;
      }
      const candidates = [...repos];
      if (input.agent === "cc") {
        for (const [root, entry] of Object.entries(state.repositories)) {
          if (
            entry.projectRoot !== project.root ||
            (!entry.dirty && Object.keys(entry.protectedChanges).length === 0) ||
            candidates.some((repo) => repo.root === root) ||
            !existsSync(root)
          )
            continue;
          const linked = knownWorktree(io, project, root);
          if (linked) candidates.push(linked);
        }
      }
      for (const repo of candidates) {
        const entry = state.repositories[repo.root];
        if (!entry) continue;
        if (Object.keys(entry.protectedChanges).length > 0) {
          const files = protectedSnapshot(io, repo, platform);
          for (const [file, original] of Object.entries(entry.protectedChanges)) {
            if (files[file]?.hash === original?.hash) delete entry.protectedChanges[file];
          }
          const unrestored = Object.keys(entry.protectedChanges);
          if (unrestored.length > 0) {
            const reason = protectedNotice(unrestored);
            if (!input.stopHookActive && !entry.protectionBlocked && progress.blocks < 2) {
              entry.protectionBlocked = true;
              progress.blocks++;
              return { decision: "block", reason } satisfies HookOutcome;
            }
            messages.push(reason);
          } else {
            entry.protectionBlocked = false;
          }
        }
        if (input.stopHookActive) {
          if (entry.checked?.status === 1) messages.push(entry.checked.notice);
          continue;
        }
        if (!entry.dirty || !repo.config.stopCommand) continue;
        const base = hookEnv().stopBase ?? repo.config.base ?? "origin/main";
        const diff = changesFingerprint(io, repo.root, base);
        if (diff === null) {
          entry.dirty = false;
          delete entry.checked;
          continue;
        }
        const result = await runStopCheck(io, repo, diff, entry);
        if (result.decision === "block") {
          if (progress.blocks < 2) {
            progress.blocks++;
            return result;
          }
          messages.push(result.reason);
        }
        if (result.decision === "allow-with-notice") messages.push(result.notice);
      }
      if (messages.length === 0) progress.blocks = 0;
      return messages.length > 0 ? advisory(messages.join("\n")) : ALLOW;
    },
    true,
  );
  return outcome ?? ALLOW;
}

export async function preInvocation(io: HookIO, input: NormalizedHookInput): Promise<HookOutcome> {
  if (input.agent !== "agy" || !input.sessionId) return ALLOW;
  const feedback = await updateState(
    io,
    input.agent,
    input.sessionId,
    (state) => {
      const message = state.pendingNotice;
      delete state.pendingNotice;
      if (!message || message === state.injectedNotice) return undefined;
      state.injectedNotice = message;
      return message;
    },
    true,
  );
  return feedback ? advisory(feedback) : ALLOW;
}

export function checkInstalled(repo: Repository): HookOutcome {
  const pkg = "@opendesignai/harness";
  const manifest = readOptional(path.join(repo.root, "package.json"));
  if (!manifest) return ALLOW;
  const declaration = JSON.parse(manifest) as {
    devDependencies?: Record<string, string>;
    dependencies?: Record<string, string>;
  };
  const expected = declaration.devDependencies?.[pkg] ?? declaration.dependencies?.[pkg];
  const requireFromRepo = createRequire(path.join(repo.root, "package.json"));
  let installed: { version?: string };
  try {
    installed = requireFromRepo(`${pkg}/package.json`) as { version?: string };
  } catch {
    return advisory(
      "od-harness could not verify its installed version. Run npm ci or pnpm install --frozen-lockfile.",
    );
  }
  if (expected && expected !== installed.version) {
    return advisory(
      "The installed od-harness version differs from the repository declaration. Run npm ci or pnpm install --frozen-lockfile.",
    );
  }
  return ALLOW;
}
