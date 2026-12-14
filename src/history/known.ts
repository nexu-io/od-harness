import { lstatSync, readFileSync, realpathSync, writeFileSync, renameSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { stateDirectory, type RepositoryState } from "../hook/runtime/state.ts";
import { object } from "../perf/compare.ts";
import { digest } from "../perf/import.ts";
import { fixes, safePath, type Hint } from "./evidence.ts";

interface Known {
  hints: Hint[];
  warnings: string[];
}
const filename = ".harness/known-issues.json";
function valid(entry: unknown): entry is Hint & Record<string, unknown> {
  return (
    object(entry) &&
    typeof entry.kind === "string" &&
    Object.hasOwn(fixes, entry.kind) &&
    safePath(entry.file) &&
    typeof entry.fingerprint === "string" &&
    /^[a-f0-9]{24}$/.test(entry.fingerprint)
  );
}
function read(file: string): unknown {
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info) return [];
  if (!info.isFile() || info.size > 256_000) throw new Error("Unavailable hints");
  return JSON.parse(readFileSync(file, "utf8"));
}
export function known(cwd: string, today: string): Known {
  const warnings: string[] = [];
  const hints: Hint[] = [];
  try {
    const dir = lstatSync(path.join(cwd, ".harness"), { throwIfNoEntry: false });
    if (dir && !dir.isDirectory()) throw new Error("Unsafe directory");
    const data = read(path.join(cwd, filename));
    if (!Array.isArray(data)) throw new Error("Invalid list");
    const seen = new Set<string>();
    for (const [index, entry] of data.entries()) {
      const label = filename + " item " + (index + 1);
      if (
        !valid(entry) ||
        typeof entry.issue !== "string" ||
        !/^https:\/\/github\.com\/[\w-]+\/[\w.-]+\/issues\/[1-9]\d*$/.test(entry.issue) ||
        typeof entry.owner !== "string" ||
        !entry.owner.trim() ||
        typeof entry.expires !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/.test(entry.expires) ||
        !Number.isFinite(Date.parse(entry.expires)) ||
        new Date(entry.expires).toISOString().slice(0, 10) !== entry.expires
      ) {
        warnings.push(
          label + " needs a fingerprint, file, kind, GitHub issue, owner and valid expiry date.",
        );
        continue;
      }
      if (seen.has(entry.fingerprint)) {
        warnings.push(label + " duplicates a fingerprint.");
        continue;
      }
      seen.add(entry.fingerprint);
      if (entry.expires < today)
        warnings.push(label + " expired. Fix the issue or review its expiry.");
      hints.push(entry);
    }
  } catch {
    warnings.push(filename + " unavailable. Check the JSON array.");
  }
  return { warnings, hints };
}

function cachePath(cwd: string, create: boolean): string {
  return path.join(stateDirectory(create), "history-" + digest(realpathSync(cwd)) + ".json");
}
export function cache(cwd: string, hints: Hint[]): void {
  try {
    const target = cachePath(cwd, true);
    const temp = target + "." + randomUUID();
    const items = hints
      .slice(0, 100)
      .map(({ kind, file, fingerprint }) => ({ kind, file, fingerprint }));
    writeFileSync(temp, JSON.stringify({ at: Date.now(), items }), { mode: 0o600, flag: "wx" });
    renameSync(temp, target);
  } catch {
    // fail-open: Reporting is independent of the optional worktree hint cache.
  }
}

function recent(cwd: string): Hint[] {
  try {
    const data = read(cachePath(cwd, false));
    if (!object(data) || typeof data.at !== "number" || !Array.isArray(data.items)) return [];
    const age = Date.now() - data.at;
    if (age >= 0 && age < 86_400_000) return data.items.filter(valid);
  } catch {
    // fail-open: A missing cache leaves checked-in hints available.
  }
  return [];
}

export function hintsFor(cwd: string, files: Set<string>, entry: RepositoryState): string[] {
  const messages: string[] = [];
  const seen = new Set(entry.history);
  const list = known(cwd, new Date().toISOString().slice(0, 10));
  for (const hint of [...list.hints, ...recent(cwd)]) {
    if (!files.has(hint.file) || seen.has(hint.fingerprint)) continue;
    seen.add(hint.fingerprint);
    messages.push(
      "Test/CI advisory " +
        hint.file +
        " " +
        hint.kind +
        " " +
        hint.fingerprint +
        ". " +
        fixes[hint.kind],
    );
    if (messages.length === 3) break;
  }
  entry.history = [...seen];
  return messages;
}
