import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { SUPPRESSIONS } from "../../cli/suppressions.ts";
import type { NormalizedHookInput, PlatformKind } from "../types.ts";
import {
  shellReviewPaths,
  stamp,
  untrackedFiles,
  worktreeSnapshot,
  worktreeStatus,
} from "./fingerprints.ts";
import type { HookIO } from "./io.ts";
import { eligibleReviewFile } from "./review-diff.ts";
import { changedProtected, protectedSnapshot } from "./protected.ts";
import { canonicalFile, inside, knownWorktree, type Repository } from "./repository.ts";
import { repoState, type RepositoryState, type SessionState, type Snapshot } from "./state.ts";

export function markDirty(entry: RepositoryState, paths: string[] | undefined): void {
  if (!paths) delete entry.reviewPaths;
  else if (!entry.dirty) entry.reviewPaths = paths;
  else if (entry.reviewPaths) entry.reviewPaths = [...new Set([...entry.reviewPaths, ...paths])];
  entry.dirty = true;
}

export function worktreeWarning(root: string, error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  return `NOT VERIFIED: ${root}: ${detail.replace(/^NOT VERIFIED: /, "")}`;
}

function prefix(input: NormalizedHookInput): string {
  const targets = input.editTargets.map((target) => target.path);
  return (
    createHash("sha256")
      .update(JSON.stringify([input.toolUseId, input.command, targets]))
      .digest("hex") + ":"
  );
}

export function editSnapshot(io: HookIO, input: NormalizedHookInput, repo: Repository): Snapshot {
  const targets: Record<string, string | null> = Object.create(null);
  for (const target of input.editTargets) {
    const file = canonicalFile(input.cwd, target.path);
    const rel = inside(repo.root, file);
    if (rel) targets[rel] = stamp(io, file)?.hash ?? null;
  }
  return { root: repo.root, targets, worktree: "", files: {} };
}

export function remember(
  state: SessionState,
  input: NormalizedHookInput,
  snapshots: Snapshot[],
): void {
  // An ID-less Post keeps a guard until Stop. Hand off the guard to the
  // next Pre only if it covers exactly the same roots and fingerprints.
  const last = Object.entries(state.pending).at(-1);
  if (
    last &&
    !input.toolUseId &&
    input.command !== null &&
    last[1].length === snapshots.length &&
    last[1].every((previous, i) => {
      const next = snapshots[i]!;
      return (
        previous.completed &&
        !previous.refresh &&
        previous.root === next.root &&
        previous.projectRoot === next.projectRoot &&
        previous.worktree === next.worktree &&
        !changedProtected(previous.files, next.files).length
      );
    })
  )
    delete state.pending[last[0]];
  state.sequence = (state.sequence ?? 0) + 1;
  state.pending[prefix(input) + state.sequence] = snapshots;
  trimPending(state);
}

export function trimPending(state: SessionState): void {
  const keys = Object.keys(state.pending);
  const cutoff = Date.now() - 60 * 60_000;
  for (const [index, key] of keys.entries()) {
    const snapshots = state.pending[key]!;
    const first = snapshots[0];
    if (index >= keys.length - 64 && (!first?.created || first.created > cutoff)) continue;
    for (const { root, projectRoot } of snapshots) {
      const entry = repoState(state, root, projectRoot ?? root);
      entry.lostSnapshot = true;
      markDirty(entry, undefined);
      entry.revision = (entry.revision ?? 0) + 1;
    }
    delete state.pending[key];
  }
}

export function pendingCalls(
  state: SessionState,
  input: NormalizedHookInput,
  project: string,
): [string, Snapshot[]][] {
  const match = prefix(input);
  // Before sequence keys, v1 only identified shell snapshots by ID or
  // command. A match permits comparison, never a maintenance exemption.
  const legacy =
    input.command === null
      ? undefined
      : createHash("sha256")
          .update(input.toolUseId ?? input.command)
          .digest("hex");
  return Object.entries(state.pending).filter(
    ([key, snapshots]) =>
      (input.event === "stop" ||
        key.startsWith(match) ||
        (key === legacy && snapshots.every((s) => !s.targets && !s.projectRoot && !s.created))) &&
      (snapshots[0]?.projectRoot ?? snapshots.at(-1)?.root) === project,
  );
}

type Apply = (entry: RepositoryState, retained?: Snapshot) => string[];
type Managed = (before: Snapshot, after: Snapshot["files"]) => boolean;

function compare(
  io: HookIO,
  repo: Repository,
  platform: PlatformKind,
  snapshots: Snapshot[],
  originals: Snapshot["files"] | undefined,
  managed?: Managed,
): Apply[] {
  const { root } = repo;
  const shell = snapshots.some((s) => !s.targets);
  const status = shell ? worktreeStatus(io, root) : "";
  const after = shell ? protectedSnapshot(io, repo, platform, untrackedFiles(status)) : {};
  const current = shell
    ? worktreeSnapshot(io, root, repo.config.independentReview, status)
    : undefined;
  const hashes = new Map<string, string | null>();
  const earliest = snapshots.find((snapshot) => !snapshot.targets);
  return snapshots.map((before) => {
    if (before.targets) {
      const paths = Object.entries(before.targets)
        .filter(([file, hash]) => {
          if (!hashes.has(file)) {
            const absolute = path.join(root, file);
            if (canonicalFile(root, file) !== absolute) return true;
            hashes.set(file, stamp(io, absolute)?.hash ?? null);
          }
          return hashes.get(file) !== hash;
        })
        .map(([file]) => file);
      return (entry) => {
        if (paths.length) {
          markDirty(
            entry,
            repo.config.independentReview ? paths.filter(eligibleReviewFile) : undefined,
          );
          entry.revision = (entry.revision ?? 0) + 1;
        }
        return [];
      };
    }
    const changed = before === earliest ? changedProtected(before.files, after) : [];
    const accepted =
      !before.completed && changed.includes(SUPPRESSIONS) && managed?.(before, after);
    const unexpected = changed.filter((file) => file !== SUPPRESSIONS || !accepted);
    const dirty = before.worktree !== current?.worktree;
    const paths = dirty
      ? shellReviewPaths(io, root, before.reviewSnapshot, current?.reviewSnapshot)
      : undefined;
    return (entry, snapshot) => {
      // Advance just the suppression stamp. Stop compares the exact result,
      // and replaying the Post cannot authorize another shrink.
      if (snapshot && accepted && before.refresh && after[SUPPRESSIONS])
        snapshot.files[SUPPRESSIONS] = after[SUPPRESSIONS];
      for (const file of unexpected) {
        if (!Object.hasOwn(entry.protectedChanges, file)) {
          Object.defineProperty(entry.protectedChanges, file, {
            enumerable: true,
            configurable: true,
            writable: true,
            value: originals?.[file] ?? null,
          });
        }
      }
      for (const [file, original] of Object.entries(entry.protectedChanges)) {
        if (after[file]?.hash === original?.hash) delete entry.protectedChanges[file];
      }
      if (!Object.keys(entry.protectedChanges).length) entry.protectionBlocked = false;
      if (dirty) markDirty(entry, paths);
      if (dirty || unexpected.length) entry.revision = (entry.revision ?? 0) + 1;
      return changed.filter((file) => Object.hasOwn(entry.protectedChanges, file));
    };
  });
}

// Resolve and fingerprint each root once outside the session lock. The returned
// callback only applies observations whose call, round and revision still match.
export function preparePending(
  io: HookIO,
  input: NormalizedHookInput,
  project: Repository,
  repos: readonly Repository[],
  platform: PlatformKind,
  prior: SessionState,
  managed?: Managed,
): (state: SessionState) => { matched: boolean; failures: Map<string, string>; touched: string[] } {
  const calls = pendingCalls(prior, input, project.root);
  const unique = calls.length === 1 && calls[0]![0].startsWith(prefix(input));
  const retain = input.event !== "stop" && (!unique || !input.toolUseId);
  const groups = Map.groupBy(
    calls.flatMap(([key, list]) => list.map((before) => ({ key, before }))),
    (item) => item.before.root,
  );
  // A later Post can arrive first. Preserve the original stamp from the
  // earliest outstanding shell call in this project, even across different IDs.
  const originals = new Map<string, Snapshot["files"]>();
  for (const list of Object.values(prior.pending)) {
    if ((list[0]?.projectRoot ?? list.at(-1)?.root) !== project.root) continue;
    for (const s of list) if (!s.targets && !originals.has(s.root)) originals.set(s.root, s.files);
  }
  const failures = new Map<string, string>();
  const updates = new Map<string, Apply[]>();
  for (const [root, items] of groups) {
    try {
      const repo =
        repos.find((r) => r.root === root) ??
        (input.agent === "cc" && !project.stopError && existsSync(root)
          ? knownWorktree(io, project, root, input.event === "stop" ? "stop" : "post-tool")
          : undefined);
      if (!repo) {
        if (project.stopError) throw new Error(project.stopError);
        continue;
      }
      if (repo.stopError) throw new Error(repo.stopError);
      const snapshots = items.map((item) => item.before);
      updates.set(
        root,
        compare(io, repo, platform, snapshots, originals.get(root), unique ? managed : undefined),
      );
    } catch (error) {
      failures.set(root, worktreeWarning(root, error));
    }
  }
  return (state: SessionState) => {
    const touched: string[] = [];
    for (const [root, items] of groups) {
      if (
        state.stopProgress[project.root]?.round !== prior.stopProgress[project.root]?.round ||
        state.repositories[root]?.revision !== prior.repositories[root]?.revision ||
        items.some(
          ({ key, before }) =>
            !state.pending[key]?.some((s) => s.root === root && s.completed === before.completed),
        )
      ) {
        failures.set(
          root,
          worktreeWarning(root, "Pending tool state changed. Retry verification."),
        );
        continue;
      }
      if (failures.has(root)) {
        const entry = repoState(state, root, project.root);
        markDirty(entry, undefined);
        entry.revision = (entry.revision ?? 0) + 1;
        continue;
      }
      const guard =
        retain && unique ? state.pending[items[0]!.key]?.find((s) => s.root === root) : undefined;
      for (const apply of updates.get(root) ?? [])
        touched.push(...apply(repoState(state, root, project.root), guard));
      if (guard && updates.has(root)) guard.completed = true;
      if (retain) continue;
      for (const { key } of items) {
        state.pending[key] = state.pending[key]!.filter((s) => s.root !== root);
        if (!state.pending[key].length) delete state.pending[key];
      }
    }
    return { matched: calls.length > 0, failures, touched };
  };
}
