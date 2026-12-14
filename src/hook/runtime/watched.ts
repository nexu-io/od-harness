import { createHash } from "node:crypto";
import { hintsFor } from "../../history/known.ts";
import { verifyBase } from "../../cli/verify-config.ts";
import { isCaseInsensitivePlatform, matchGlob } from "../paths.ts";
import type { AgentKind, PlatformKind } from "../types.ts";
import { recordWatched } from "./decision-log.ts";
import type { HookIO } from "./io.ts";
import type { Repository } from "./repository.ts";
import { updateState } from "./state.ts";

const SHOWN = 20;

/**
 * Files changed since the merge base that match `hooks.watchFiles`: tests, test data and the
 * configuration that decides whether checks pass. Committed, uncommitted and untracked changes
 * count, deletions included.
 */
function changedPaths(io: HookIO, repo: Repository): string[] {
  const base = verifyBase(repo.root, undefined, repo.config.base, undefined, io.git.bind(io));
  const changed = io.git(repo.root, ["diff", "--no-renames", "--name-only", "-z", base, "--"]);
  const untracked = io.git(repo.root, ["ls-files", "-z", "--others", "--exclude-standard"]);
  return [...new Set(`${changed ?? ""}\0${untracked ?? ""}`.split("\0"))].filter(Boolean);
}

export async function historyNotice(
  io: HookIO,
  agent: AgentKind,
  session: string,
  repo: Repository,
): Promise<string[]> {
  try {
    const files = new Set(changedPaths(io, repo));
    return (
      (await updateState(io, agent, session, (state) => {
        const entry = state.repositories[repo.root];
        return entry ? hintsFor(repo.root, files, entry) : [];
      })) ?? []
    );
  } catch {
    // fail-open: History must never change the Stop decision.
    return [];
  }
}

function watchedChanges(io: HookIO, repo: Repository, platform: PlatformKind): string[] {
  const patterns = repo.config.watchFiles ?? [];
  const insensitive = isCaseInsensitivePlatform(platform);
  return changedPaths(io, repo)
    .filter((file) => file && patterns.some((pattern) => matchGlob(file, pattern, insensitive)))
    .toSorted();
}

function notice(files: readonly string[]): string {
  const more = files.length > SHOWN ? [`- and ${files.length - SHOWN} more`] : [];
  return [
    "od-harness advisory: this change edits tests, test data or check configuration (hooks.watchFiles):",
    ...files.slice(0, SHOWN).map((file) => `- ${file}`),
    ...more,
    "Check in review that no test or check was weakened, skipped or loosened. This notice does not block.",
  ].join("\n");
}

/**
 * The advisory for a repository the session changed, once for each set of watched files. It never
 * blocks Stop, and any failure leaves Stop as it was.
 */
export async function watchedFilesNotice(
  io: HookIO,
  agent: AgentKind,
  session: string,
  repo: Repository,
  platform: PlatformKind,
): Promise<string | undefined> {
  if (!repo.config.watchFiles?.length) return undefined;
  try {
    const files = watchedChanges(io, repo, platform);
    const key = createHash("sha256").update(JSON.stringify(files)).digest("hex");
    const fresh = await updateState(io, agent, session, (state) => {
      const entry = state.repositories[repo.root];
      if (!entry || entry.watched === key) return false;
      entry.watched = key;
      return files.length > 0;
    });
    if (!fresh) return undefined;
    recordWatched(agent, repo.root);
    return notice(files);
  } catch {
    // fail-open: The advisory is optional and must not change the Stop decision.
    return undefined;
  }
}
