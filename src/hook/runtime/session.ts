import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { parse } from "yaml";
import { childEnv } from "../../cli/child-env.ts";
import { hintsFor } from "../../history/known.ts";
import { consumeNotice } from "../../perf/notice.ts";
import { stopEvidence } from "./evidence.ts";
import { verifyBase } from "../../cli/verify-config.ts";
import type { HookOutcome, NormalizedHookInput, PlatformKind } from "../types.ts";
import { analyzeShellCommand } from "../shell/expand.ts";
import {
  changesFingerprint,
  shellReviewPaths,
  untrackedFiles,
  worktreeSnapshot,
  worktreeStatus,
} from "./fingerprints.ts";
import { HookIO, readOptional } from "./io.ts";
import { lintEditedFile } from "./lint.ts";
import { changedProtected, protectedSnapshot } from "./protected.ts";
import { canReuseVerifyReceipt } from "./receipt.ts";
import { eligibleReviewFile } from "./review-diff.ts";
import { reviewVerifiedChange, settleInterruptedReview } from "./stop-review.ts";
import { watchedFilesNotice, historyNotice } from "./watched.ts";
import { canonicalFile, inside, knownWorktree, type Repository } from "./repository.ts";
import {
  takeStopBlock,
  repoState,
  setStopUnverified,
  UnsafeTempDirectoryError,
  updateState,
  type RepositoryState,
} from "./state.ts";

const ALLOW: HookOutcome = { decision: "allow" };
type StopResult = HookOutcome | "reused-receipt" | "verified";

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
  try {
    await updateState(io, input.agent, input.sessionId, (state) => {
      state.pending[pendingKey(input)] = repos.map((repo) => {
        const status = worktreeStatus(io, repo.root);
        return {
          root: repo.root,
          ...worktreeSnapshot(io, repo.root, repo.config.independentReview, status),
          files: protectedSnapshot(io, repo, platform, untrackedFiles(status)),
        };
      });
    });
  } catch (error) {
    if (!(error instanceof UnsafeTempDirectoryError)) throw error;
  }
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
  if (command.name === "od-harness" && args[0] === "baseline" && args[1] === "move") {
    return new Set(["oxlint-suppressions.json"]);
  }
  return new Set();
}

function protectedNotice(files: readonly string[]): string {
  return `A shell command changed protected files:\n${files.map((file) => `- ${file}`).join("\n")}\nRestore tracked files from the index with git restore -- <file> (equivalent to git checkout -- <file>). Ask a maintainer to restore installed harness files or Git metadata.`;
}

function isPostToolError(input: NormalizedHookInput): boolean {
  return input.toolError !== null && input.toolError.length > 0;
}

function markDirty(entry: RepositoryState, paths: string[] | undefined): void {
  if (!paths) delete entry.reviewPaths;
  else if (!entry.dirty) entry.reviewPaths = paths;
  else if (entry.reviewPaths) entry.reviewPaths = [...new Set([...entry.reviewPaths, ...paths])];
  entry.dirty = true;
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
        const status = worktreeStatus(io, repo.root);
        const after = protectedSnapshot(io, repo, platform, untrackedFiles(status));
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
        const current = worktreeSnapshot(io, repo.root, repo.config.independentReview, status);
        const dirty = before.worktree !== current.worktree;
        if (dirty)
          markDirty(
            entry,
            shellReviewPaths(io, repo.root, before.reviewSnapshot, current.reviewSnapshot),
          );
        if (dirty || changed.some((file) => !managed.has(file))) {
          entry.revision = (entry.revision ?? 0) + 1;
        }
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
        if (repo.config.history) messages.push(...hintsFor(repo.root, files, entry));
        markDirty(
          entry,
          repo.config.independentReview ? [...files].filter(eligibleReviewFile) : undefined,
        );
        entry.revision = (entry.revision ?? 0) + 1;
        for (const file of files) {
          for (
            let dir = path.posix.dirname(file);
            input.agent === "agy" && dir !== ".";
            dir = path.posix.dirname(dir)
          ) {
            const instructions = path.posix.join(dir, "AGENTS.md");
            if (
              entry.notifiedDirectories.includes(dir) ||
              !existsSync(path.join(repo.root, instructions))
            )
              continue;
            entry.notifiedDirectories.push(dir);
            messages.push(`Read ${instructions} before editing in this directory again.`);
          }
          lintTargets.push({ root: repo.root, file });
        }
      }
    }
    if (input.command !== null && !pending) {
      messages.push(
        "Shell pre-tool snapshot is missing. Protected file changes could not be checked.",
      );
      const entry = repoState(state, active.root, active.projectRoot);
      markDirty(entry, undefined);
      entry.revision = (entry.revision ?? 0) + 1;
    }
  });
  for (const { root, file } of lintTargets) {
    try {
      messages.push(...(await lintEditedFile(io, root, file)));
    } catch (error) {
      messages.push(error instanceof Error ? error.message : "Single-file lint could not complete");
    }
  }
  if (input.command !== null) {
    const hint = consumeNotice(input.cwd, input.toolResult);
    if (hint) messages.push(hint);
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
  [executable, ...args]: readonly [string, ...string[]],
  fingerprint: string,
  deferEvidence: boolean,
): Promise<NonNullable<RepositoryState["checked"]>> {
  // Stop checks receipts separately, including on a static check cache hit.
  const env = deferEvidence ? childEnv({ OD_HARNESS_STOP_CHECK: "1" }) : undefined;
  const result = await io.commandTail(repo.root, executable, args, env);
  const detail = result.output.trim().slice(-4000);
  const status = result.status === 0 || result.status === 1 ? result.status : 2;
  const instruction =
    repo.config.mode === "advisory" ? "" : " Fix the reported issues before finishing.";
  const notice =
    status === 1
      ? `The od-harness Stop check failed.${instruction}
${detail}`
      : `The od-harness Stop check could not run (exit ${result.status}).
${detail}`;
  return { fingerprint, status, notice };
}

async function checkChangesForStop(
  io: HookIO,
  repo: Repository,
  command: Repository["config"]["stopCommand"],
  cached: RepositoryState["checked"],
  sandbox: boolean,
) {
  try {
    // Keep time to record the outcome even when Git or the command runs out of time.
    const checkIO = new HookIO(io.remaining() - 1000);
    const resolveBase = () =>
      verifyBase(repo.root, undefined, repo.config.base, undefined, checkIO.git.bind(checkIO));
    const base = resolveBase();
    const fingerprint = changesFingerprint(checkIO, repo.root, base);
    const needsCheck =
      fingerprint !== null && (cached?.fingerprint !== fingerprint || cached.status === 2);
    const reused =
      needsCheck &&
      !!command &&
      canReuseVerifyReceipt(checkIO, repo.root, command, base, fingerprint, sandbox);
    const checked =
      needsCheck && !reused && command
        ? await runStopCheck(checkIO, repo, command, fingerprint, !!repo.config.evidence)
        : undefined;
    const stillCurrent =
      !checked || changesFingerprint(checkIO, repo.root, resolveBase()) === fingerprint;
    const evidence =
      repo.config.evidence && fingerprint && stillCurrent
        ? stopEvidence(
            checkIO,
            { root: repo.root, base, fingerprint },
            repo.config.evidence,
            sandbox,
          )
        : undefined;
    return { base, fingerprint, checked, stillCurrent, reused, evidence };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const checked = {
      fingerprint: null,
      status: 2 as const,
      notice: `The od-harness Stop check could not complete.\n${detail}`,
    };
    return { fingerprint: null, checked, stillCurrent: true, reused: false };
  }
}

export async function stop(
  io: HookIO,
  input: NormalizedHookInput,
  project: Repository,
  repos: readonly Repository[],
  platform: PlatformKind,
): Promise<HookOutcome> {
  const session = input.sessionId;
  if (!session) return ALLOW;
  if (
    input.agent === "agy" &&
    (input.terminationReason !== "NO_TOOL_CALL" || input.fullyIdle !== true)
  ) {
    return ALLOW;
  }

  const round = input.stopRound
    ? createHash("sha256").update(input.stopRound).digest("hex")
    : undefined;
  const snapshot = await updateState(
    io,
    input.agent,
    session,
    (state) => {
      const progress = (state.stopProgress[project.root] ??= { blocks: 0 });
      const newRound = !input.stopHookActive && round !== undefined && progress.round !== round;
      if (progress.review) settleInterruptedReview(input.agent, progress.review, newRound);
      if (newRound) {
        delete progress.review;
        progress.round = round;
        progress.blocks = 0;
      }
      return { repositories: state.repositories, round: progress.round, blocks: progress.blocks };
    },
    true,
  );
  if (!snapshot) return ALLOW;

  const candidates = [...repos];
  if (input.agent === "cc") {
    for (const [root, entry] of Object.entries(snapshot.repositories)) {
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

  const messages: string[] = [];
  let reusedReceipt = false;
  for (const repo of candidates) {
    const original = snapshot.repositories[repo.root];
    if (!original) continue;
    if (Object.keys(original.protectedChanges).length > 0) {
      const files = protectedSnapshot(io, repo, platform);
      const protection = await updateState(io, input.agent, session, (state): HookOutcome => {
        const entry = state.repositories[repo.root];
        const progress = state.stopProgress[project.root];
        if (!entry || entry.revision !== original.revision || progress?.round !== snapshot.round)
          return ALLOW;
        for (const [file, previous] of Object.entries(entry.protectedChanges)) {
          if (files[file]?.hash === previous?.hash) delete entry.protectedChanges[file];
        }
        const unrestored = Object.keys(entry.protectedChanges);
        if (unrestored.length === 0) {
          entry.protectionBlocked = false;
          return ALLOW;
        }
        const reason = protectedNotice(unrestored);
        if (!input.stopHookActive && !entry.protectionBlocked && takeStopBlock(progress, repo)) {
          entry.protectionBlocked = true;
          return { decision: "block", reason };
        }
        return advisory(reason);
      });
      if (protection?.decision === "block") return protection;
      if (protection?.decision === "allow-with-notice") messages.push(protection.notice);
    }
    const command = repo.config.stopCommand;
    if (!original.dirty) continue;
    if (!command) {
      if (repo.config.independentReview)
        messages.push("NOT VERIFIED: Independent review requires a configured hooks.stopCommand.");
      if (!repo.config.evidence) continue;
    }

    const { base, fingerprint, checked, stillCurrent, reused, evidence } =
      await checkChangesForStop(
        io,
        repo,
        command,
        original.checked,
        input.agent === "cc" && (repo.config.sandbox ?? []).includes("claude"),
      );
    let result = await updateState(io, input.agent, session, (state): StopResult => {
      const entry = state.repositories[repo.root];
      const progress = state.stopProgress[project.root];
      if (
        !entry?.dirty ||
        entry.revision !== original.revision ||
        progress?.round !== snapshot.round
      ) {
        return ALLOW;
      }
      if (fingerprint === null && !checked) {
        setStopUnverified(repo.root, false);
        entry.dirty = false;
        delete entry.checked;
        return ALLOW;
      }
      // When the command also fails, advisory Stop still reports missing runtime evidence.
      const reportFailure = (failure: NonNullable<RepositoryState["checked"]>): HookOutcome => {
        const notice = failure.status === 2 ? `NOT VERIFIED: ${failure.notice}` : failure.notice;
        if (failure.status === 2) setStopUnverified(repo.root, true);
        else if (repo.config.mode === "advisory" && stillCurrent)
          setStopUnverified(repo.root, !!evidence);
        if (repo.config.mode === "advisory" && evidence)
          return advisory(`${notice}\nNOT VERIFIED: ${evidence.notice}`);
        return advisory(notice);
      };
      const verified = (): StopResult => {
        entry.dirty = !!evidence || (!!command && repo.config.independentReview === true);
        if (evidence?.block && takeStopBlock(progress, repo)) {
          return { decision: "block", reason: evidence.notice };
        }
        setStopUnverified(repo.root, !!evidence);
        if (evidence) messages.push(`NOT VERIFIED: ${evidence.notice}`);
        return reused ? "reused-receipt" : "verified";
      };
      if (!command && !checked) return verified();
      const prior = entry.checked;
      if (prior?.fingerprint === fingerprint && prior.status !== 2)
        return prior.status === 0 ? verified() : reportFailure(prior);
      if (reused || checked) entry.stopChecks = (entry.stopChecks ?? 0) + 1;
      if (reused) {
        delete entry.checked;
        return verified();
      }
      if (!checked) return ALLOW;
      if (stillCurrent) {
        entry.checked = checked;
        if (checked.status !== 2 && repo.config.mode !== "advisory")
          setStopUnverified(repo.root, false);
      }
      if (checked.status === 0) {
        if (!stillCurrent) return ALLOW;
        return verified();
      }
      if (takeStopBlock(progress, repo)) {
        return { decision: "block", reason: checked.notice };
      }
      return reportFailure(checked);
    });
    if (result === "reused-receipt") reusedReceipt = true;
    if (result === "verified" || result === "reused-receipt") {
      if (!command || !repo.config.independentReview || !fingerprint || !base) continue;
      result = await reviewVerifiedChange(io, {
        agent: input.agent,
        session,
        round: snapshot.round,
        revision: original.revision,
        evidencePending: !!evidence,
        paths: original.reviewPaths,
        repo,
        base,
        fingerprint,
      });
    }
    if (result?.decision === "block") return result;
    if (result?.decision === "allow-with-notice") messages.push(result.notice);
  }
  if (messages.length === 0) {
    await updateState(io, input.agent, session, (state) => {
      const progress = state.stopProgress[project.root];
      if (progress && progress.round === snapshot.round && progress.blocks === snapshot.blocks) {
        progress.blocks = 0;
        if (
          progress.review?.notice !== undefined &&
          Object.values(state.repositories).every(
            (entry) =>
              entry.projectRoot !== project.root ||
              (!entry.dirty && !Object.keys(entry.protectedChanges).length),
          )
        )
          delete progress.review;
      }
    });
  }
  if (reusedReceipt && project.config.mode !== "advisory")
    messages.push("Reused the od-harness verify receipt for this worktree.");
  for (const repo of candidates) {
    if (!snapshot.repositories[repo.root]?.revision) continue;
    const watched = await watchedFilesNotice(io, input.agent, session, repo, platform);
    if (watched) messages.push(watched);
    if (repo.config.history)
      messages.push(...(await historyNotice(io, input.agent, session, repo)));
  }
  return messages.length > 0 ? advisory(messages.join("\n")) : ALLOW;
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

function catalogVersion(root: string, pkg: string, name: string): string | undefined {
  try {
    const text = readOptional(path.join(root, "pnpm-workspace.yaml"));
    if (text === undefined) return undefined;
    const workspace = parse(text, { logLevel: "silent" }) as {
      catalog?: Record<string, unknown>;
      catalogs?: Record<string, Record<string, unknown>>;
    } | null;
    const catalog =
      !name || name === "default"
        ? (workspace?.catalog ?? workspace?.catalogs?.["default"])
        : workspace?.catalogs?.[name];
    const version = catalog?.[pkg];
    return typeof version === "string" ? version : undefined;
  } catch {
    // fail-open: A catalog we cannot parse provides no version to compare.
    return undefined;
  }
}

export function checkInstalled(repo: Repository): HookOutcome {
  const pkg = "@opendesignai/harness";
  const manifest = readOptional(path.join(repo.root, "package.json"));
  if (!manifest) return ALLOW;
  const declaration = JSON.parse(manifest) as {
    devDependencies?: Record<string, string>;
    dependencies?: Record<string, string>;
  };
  const specifier = declaration.devDependencies?.[pkg] ?? declaration.dependencies?.[pkg];
  const expected = specifier?.startsWith("catalog:")
    ? catalogVersion(repo.root, pkg, specifier.slice("catalog:".length))
    : specifier;
  if (!expected && specifier?.startsWith("catalog:")) return ALLOW;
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
