import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { SUPPRESSIONS } from "../../cli/suppressions.ts";
import { childEnv } from "../../cli/child-env.ts";
import { hintsFor } from "../../history/known.ts";
import { consumeNotice } from "../../perf/notice.ts";
import { stopEvidence } from "./evidence.ts";
import { verifyBase } from "../../cli/verify-config.ts";
import type { HookOutcome, NormalizedHookInput, PlatformKind } from "../types.ts";
import { isTrackedTool } from "../adapters/normalize.ts";
import {
  changesFingerprint,
  untrackedFiles,
  worktreeSnapshot,
  worktreeStatus,
} from "./fingerprints.ts";
import {
  editSnapshot,
  markDirty,
  pendingCalls,
  preparePending,
  remember,
  trimPending,
  worktreeWarning,
} from "./pending.ts";
import { HookIO } from "./io.ts";
import {
  baselineVerdict,
  managedBaselineCommand,
  refreshSnapshot,
  sameRoot,
} from "./managed-baseline.ts";
import { lintEditedFile } from "./lint.ts";
import { protectedSnapshot } from "./protected.ts";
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
  type SessionState,
} from "./state.ts";

const ALLOW: HookOutcome = { decision: "allow" };
type StopResult = HookOutcome | "reused-receipt" | "verified";

export function advisory(notice: string): HookOutcome {
  return { decision: "allow-with-notice", notice, ruleId: "hook-runtime" };
}

export async function beforeTool(
  io: HookIO,
  input: NormalizedHookInput,
  repos: readonly Repository[],
  platform: PlatformKind,
): Promise<void> {
  if (!input.sessionId) return;
  try {
    const managed = managedBaselineCommand(input);
    const created = Date.now();
    const snapshots = repos.map((repo) => {
      const projectRoot = repo.projectRoot;
      if (input.command === null) return { ...editSnapshot(io, input, repo), projectRoot, created };
      const status = worktreeStatus(io, repo.root);
      const files = protectedSnapshot(io, repo, platform, untrackedFiles(status));
      const refresh =
        managed && sameRoot(managed.root, repo.root)
          ? refreshSnapshot(repo.root, files[SUPPRESSIONS]?.hash)
          : undefined;
      return {
        root: repo.root,
        projectRoot,
        created,
        ...worktreeSnapshot(io, repo.root, repo.config.independentReview, status),
        files,
        ...(refresh ? { refresh } : {}),
      };
    });
    await updateState(io, input.agent, input.sessionId, (state) =>
      remember(state, input, snapshots),
    );
  } catch (error) {
    if (!(error instanceof UnsafeTempDirectoryError)) throw error;
  }
}

function protectedNotice(files: readonly string[]): string {
  return `This worktree has changed protected files:\n${files.map((file) => `- ${file}`).join("\n")}\nRestore tracked files from the index with git restore -- <file> (equivalent to git checkout -- <file>). Ask a maintainer to restore installed harness files or Git metadata.`;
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
  if (input.command === null && input.editTargets.length === 0) {
    if (input.sessionId && isTrackedTool(input))
      return advisory(
        [
          notice,
          "NOT VERIFIED: PostToolUse is missing its command or edit target. Stop will check pending snapshots.",
        ]
          .filter(Boolean)
          .join("\n"),
      );
    return notice ? advisory(notice) : ALLOW;
  }
  if (!input.sessionId) throw new Error("PostToolUse payload is missing the session identifier");
  const messages = notice ? [notice] : [];
  const lintTargets: { root: string; file: string }[] = [];
  const project = repos.find((repo) => repo.root === active.projectRoot) ?? active;
  const prior =
    input.command !== null
      ? await updateState(io, input.agent, input.sessionId, (state) => state, true)
      : undefined;
  const command = managedBaselineCommand(input);
  const apply =
    prior &&
    preparePending(io, input, project, repos, platform, prior, (before, after) =>
      baselineVerdict(
        command,
        before.root,
        isPostToolError(input),
        before.refresh,
        after[SUPPRESSIONS]?.hash,
      ),
    );
  await updateState(io, input.agent, input.sessionId, (state) => {
    const pending = apply?.(state);
    if (pending) {
      messages.push(...pending.failures.values());
      if (pending.touched.length) messages.push(protectedNotice([...new Set(pending.touched)]));
    }

    if (input.editTargets.length > 0 && !isPostToolError(input)) {
      const matches = pendingCalls(state, input, project.root);
      const covered = new Map<string, Set<string>>();
      for (const repo of repos) {
        const files = new Set(
          input.editTargets.flatMap(({ path: file }) => {
            const rel = inside(repo.root, canonicalFile(input.cwd, file));
            return rel === null ? [] : [rel];
          }),
        );
        covered.set(repo.root, files);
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
      // An edit Post already schedules its targets for Stop. Only retire
      // an unambiguous Pre when every original target is accounted for.
      if (
        matches.length === 1 &&
        matches[0]?.[1].every(({ root, targets }) => {
          const files = covered.get(root);
          return files && targets && Object.keys(targets).every((file) => files.has(file));
        })
      )
        delete state.pending[matches[0][0]];
    }
    if (input.command !== null && !pending?.matched) {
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
    const after = checked ? changesFingerprint(checkIO, repo.root, resolveBase()) : fingerprint;
    const stillCurrent = after === fingerprint;
    const evidence =
      repo.config.evidence && fingerprint && stillCurrent
        ? stopEvidence(
            checkIO,
            { root: repo.root, base, fingerprint },
            repo.config.evidence,
            sandbox,
          )
        : undefined;
    return { base, fingerprint, checked, stillCurrent, cleaned: after === null, reused, evidence };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const checked = {
      fingerprint: null,
      status: 2 as const,
      notice: `The od-harness Stop check could not complete.\n${detail}`,
    };
    return { fingerprint: null, checked, stillCurrent: true, cleaned: false, reused: false };
  }
}

// agy 1.5.32 Stop contract and ExecutorTerminationReason enum. These endings
// do not request verification, even if the payload omits the idle flag.
const AGY_OTHER_ENDINGS = new Set([
  "ERROR",
  "USER_CANCELED",
  "MAX_INVOCATIONS",
  "MAX_FORCED_INVOCATIONS",
  "EARLY_CONTINUE",
  "TERMINAL_STEP_TYPE",
  "TERMINAL_CUSTOM_HOOK",
  "INJECTED_RESPONSE",
  "MAX_TOKEN_BUDGET_EXCEEDED",
  "CHAINED",
  "HALTED_STEP",
]);

function firstStopWarning(state: SessionState): boolean {
  if (state.warnedAgyStop) return false;
  state.warnedAgyStop = true;
  return true;
}

export async function stop(
  io: HookIO,
  input: NormalizedHookInput,
  project: Repository,
  repos: readonly Repository[],
  platform: PlatformKind,
): Promise<HookOutcome> {
  const failures = new Map<string, string>();
  for (const repo of repos) {
    if (repo.stopError) failures.set(repo.root, worktreeWarning(repo.root, repo.stopError));
  }
  const initial = failures.size ? advisory([...failures.values()].join("\n")) : ALLOW;
  const session = input.sessionId;
  if (
    input.agent === "agy" &&
    (input.fullyIdle === false || AGY_OTHER_ENDINGS.has(input.terminationReason ?? ""))
  )
    return initial;
  const skipped = (reason: string) =>
    advisory([`NOT VERIFIED: od-harness skipped Stop. ${reason}`, ...failures.values()].join("\n"));
  if (!session?.trim()) return skipped("Missing session ID.");
  if (
    input.agent === "agy" &&
    (input.terminationReason !== "NO_TOOL_CALL" || input.fullyIdle !== true)
  ) {
    return (await updateState(io, input.agent, session, firstStopWarning))
      ? skipped("Check agy fullyIdle and terminationReason fields.")
      : initial;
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
      trimPending(state);
      return {
        state,
        repositories: state.repositories,
        round: progress.round,
        blocks: progress.blocks,
      };
    },
    true,
  );
  if (!snapshot) return initial;

  if (pendingCalls(snapshot.state, input, project.root).length) {
    const apply = preparePending(io, input, project, repos, platform, snapshot.state);
    const updated = await updateState(io, input.agent, session, (state) => {
      const result = apply(state);
      for (const [root, warning] of result.failures) failures.set(root, warning);
      return state.repositories;
    });
    if (updated) snapshot.repositories = updated;
  }
  const candidates = repos.filter((repo) => !repo.stopError);
  if (input.agent === "cc" && !project.stopError) {
    for (const [root, entry] of Object.entries(snapshot.repositories)) {
      if (
        entry.projectRoot !== project.root ||
        (!entry.dirty && Object.keys(entry.protectedChanges).length === 0) ||
        repos.some((repo) => repo.root === root) ||
        !existsSync(root)
      )
        continue;
      try {
        const linked = knownWorktree(io, project, root, "stop");
        if (linked) candidates.push(linked);
      } catch (error) {
        failures.set(root, worktreeWarning(root, error));
      }
    }
  }

  const unreadable = new Set(failures.keys());
  for (const repo of candidates) {
    if (!unreadable.has(repo.root) && snapshot.repositories[repo.root]?.lostSnapshot)
      failures.set(
        repo.root,
        worktreeWarning(
          repo.root,
          "A pre-tool snapshot expired or the pending limit was exceeded. Check this worktree manually.",
        ),
      );
  }
  if (failures.size) {
    await updateState(io, input.agent, session, (state) => {
      if (state.stopProgress[project.root]?.round !== snapshot.round) return;
      for (const [root, notice] of failures) {
        const entry = state.repositories[root];
        const prior = snapshot.repositories[root];
        if (
          !entry?.dirty ||
          !prior ||
          entry.revision !== prior.revision ||
          !isDeepStrictEqual(entry.checked, prior.checked)
        )
          continue;
        if (!unreadable.has(root)) delete entry.lostSnapshot;
        else entry.checked = { fingerprint: null, status: 2, notice };
        try {
          setStopUnverified(root, true);
        } catch {
          // A marker write failure must not suppress another worktree's Stop check.
          failures.set(root, `${notice} Could not save the verification warning.`);
        }
      }
    });
  }
  const messages = [...failures.values()];
  const withWarnings = (block: Extract<HookOutcome, { decision: "block" }>): HookOutcome =>
    failures.size ? { ...block, reason: [block.reason, ...failures.values()].join("\n") } : block;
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
      if (protection?.decision === "block") return withWarnings(protection);
      if (protection?.decision === "allow-with-notice") messages.push(protection.notice);
    }
    const command = repo.config.stopCommand;
    if (!original.dirty) continue;
    if (!command) {
      if (repo.config.independentReview)
        messages.push("NOT VERIFIED: Independent review requires a configured hooks.stopCommand.");
      if (!repo.config.evidence) {
        if (
          !failures.has(repo.root) &&
          original.checked?.status === 2 &&
          !repo.config.independentReview
        ) {
          await updateState(io, input.agent, session, (state) => {
            const entry = state.repositories[repo.root];
            if (
              !entry ||
              entry.revision !== original.revision ||
              state.stopProgress[project.root]?.round !== snapshot.round ||
              !isDeepStrictEqual(entry.checked, original.checked)
            )
              return;
            delete entry.checked;
            setStopUnverified(repo.root, false);
          });
        }
        continue;
      }
    }

    const { base, fingerprint, checked, stillCurrent, cleaned, reused, evidence } =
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
      if (!entry?.dirty || progress?.round !== snapshot.round) return ALLOW;
      const moving = checked?.status === 0 && !stillCurrent;
      const reason =
        "The worktree changed during the od-harness Stop check. Recheck the final change.";
      if (entry.revision !== original.revision) {
        // A concurrent tool Post owns the new revision. Report the moving
        // tree without spending this round's block budget.
        if (!moving) return ALLOW;
        setStopUnverified(repo.root, true);
        return advisory(`NOT VERIFIED: ${reason}`);
      }
      if (moving && !(cleaned && repo.config.mode === "advisory")) {
        // Retry on the next Stop with a fresh base, fingerprint and evidence.
        // A check can edit paths that were absent from the tool snapshots.
        delete entry.checked;
        delete entry.reviewPaths;
        entry.stopChecks = (entry.stopChecks ?? 0) + 1;
        if (takeStopBlock(progress, repo)) return { decision: "block", reason };
        setStopUnverified(repo.root, true);
        return advisory(`NOT VERIFIED: ${reason}`);
      }
      // An advisory check that restored the base leaves nothing to verify.
      if (moving || (fingerprint === null && !checked)) {
        setStopUnverified(repo.root, failures.has(repo.root));
        entry.dirty = false;
        delete entry.checked;
        return ALLOW;
      }
      // When the command also fails, advisory Stop still reports missing runtime evidence.
      const reportFailure = (failure: NonNullable<RepositoryState["checked"]>): HookOutcome => {
        const notice = failure.status === 2 ? `NOT VERIFIED: ${failure.notice}` : failure.notice;
        if (failure.status === 2) setStopUnverified(repo.root, true);
        else if (repo.config.mode === "advisory" && stillCurrent)
          setStopUnverified(repo.root, !!evidence || failures.has(repo.root));
        if (repo.config.mode === "advisory" && evidence)
          return advisory(`${notice}\nNOT VERIFIED: ${evidence.notice}`);
        return advisory(notice);
      };
      const verified = (): StopResult => {
        entry.dirty = !!evidence || (!!command && repo.config.independentReview === true);
        if (evidence?.block && takeStopBlock(progress, repo)) {
          return { decision: "block", reason: evidence.notice };
        }
        setStopUnverified(repo.root, !!evidence || failures.has(repo.root));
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
          setStopUnverified(repo.root, failures.has(repo.root));
      }
      if (checked.status === 0) return verified();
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
    if (result?.decision === "block") return withWarnings(result);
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
