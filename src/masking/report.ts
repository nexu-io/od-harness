import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { changedFiles, readBlob, regularBlobsAt, renamesSince, resolveRef } from "../cli/git.ts";
import { existsExactly } from "../cli/moves.ts";
import { eligible, scan, type Entry } from "./scan.ts";

function change(old: Entry | undefined, next: Entry): string | undefined {
  const { kind, value } = next;
  if (kind === "todo") return "added";
  if (kind === "skipIf" || kind === "skip") return old ? "condition changed (review)" : "added";
  const retry = kind === "retry" || kind === "retries";
  const before = old?.value;
  if (kind === "timeout" && !old && !next.scope.startsWith("playwright:")) return;
  if (kind === "timeout-minutes" && before === undefined) return;
  if (typeof before === "string" || typeof value === "string") return "expression changed (review)";
  if (value === undefined)
    return before === undefined ? undefined : before + " to inherited (review)";
  if (before === undefined) {
    if (retry) return value > 0 ? "set to " + value : undefined;
    return "set to " + value + " (review inherited limit)";
  }
  const convert = (n: number) => (!retry && kind !== "timeout-minutes" && n === 0 ? Infinity : n);
  if (convert(value) > convert(before)) return before + " to " + value;
}

function key(entry: Entry): string {
  return JSON.stringify([entry.file, entry.scope, entry.kind]);
}
function moveKey(entry: Entry): string {
  return JSON.stringify([path.posix.dirname(entry.file), entry.scope, entry.kind, entry.value]);
}
type Finding = Pick<Entry, "file" | "kind" | "line" | "reason"> & { detail: string };
export function differences(base: Entry[], head: Entry[]): Finding[] {
  const rest = new Map<string, Entry[]>();
  for (const entry of base) {
    const group = rest.get(key(entry)) ?? [];
    group.push(entry);
    rest.set(key(entry), group);
  }
  // Cancel identical declarations first, so reordering duplicate titles does not create a delta.
  const remaining = head.filter((entry) => {
    const group = rest.get(key(entry));
    if (!group) return true;
    const index = group.findIndex((old) => old.value === entry.value);
    if (index < 0) return true;
    group.splice(index, 1);
    return false;
  });
  // Match same-file edits before considering cross-file moves. Each old declaration pays for one match.
  const pairs = remaining.map((entry) => ({ entry, old: rest.get(key(entry))?.shift() }));
  // A suite split may move declarations that Git cannot recognize as whole-file renames.
  const removed = new Map<string, number>();
  for (const group of rest.values()) {
    for (const entry of group) {
      if (entry.kind === "skip" || entry.kind === "skipIf" || entry.kind === "todo") {
        const id = moveKey(entry);
        removed.set(id, (removed.get(id) ?? 0) + 1);
      }
    }
  }
  const added = new Map<string, number>();
  for (const { entry, old } of pairs) {
    if (old) continue;
    const id = moveKey(entry);
    added.set(id, (added.get(id) ?? 0) + 1);
  }
  return pairs.flatMap(({ entry, old }) => {
    const id = moveKey(entry);
    if (!old && removed.get(id) === 1 && added.get(id) === 1) return [];
    const detail = change(old, entry);
    return detail
      ? [{ file: entry.file, kind: entry.kind, detail, line: entry.line, reason: entry.reason }]
      : [];
  });
}

function location(file: string): string {
  return /^[a-zA-Z0-9_./-]+$/.test(file) && !file.includes("..") ? file : "[path omitted]";
}

export function maskingReport(cwd: string, ref: string): string {
  try {
    const base = resolveRef(cwd, ref);
    const files = [...new Set(changedFiles(cwd, base, true))].filter(eligible).toSorted();
    if (!files.length) return "";
    const blobs = regularBlobsAt(cwd, base);
    const moves = renamesSince(cwd, base);
    const before: Entry[] = [];
    const after: Entry[] = [];
    const moved = new Set(moves.values());
    let unreadable = 0;
    for (const file of files) {
      try {
        const target = path.join(cwd, file);
        const stat = lstatSync(target, { throwIfNoEntry: false });
        if (moved.has(file) && !existsExactly(cwd, file)) continue;
        if (
          stat &&
          (!stat.isFile() ||
            !realpathSync(target).startsWith(realpathSync(cwd) + path.sep) ||
            stat.size > 2_000_000)
        ) {
          unreadable++;
          continue;
        }
        const previous = moves.get(file) ?? file;
        const blob = blobs.get(previous);
        const prior = blob && eligible(previous) ? scan(previous, readBlob(cwd, blob)) : [];
        const current = stat ? scan(file, readFileSync(target, "utf8")) : [];
        for (const entry of prior) before.push({ ...entry, file });
        for (const entry of current) after.push(entry);
      } catch {
        unreadable++;
      }
    }
    const hints = differences(before, after).map((item) => {
      const advice = item.reason ? "reason present" : "add a reason and restoration condition";
      return [
        location(item.file) + ":" + item.line,
        item.kind,
        item.detail,
        "(" + advice + ")",
      ].join(" ");
    });
    if (!hints.length && !unreadable) return "";
    return [
      "Test masking advisory (" + hints.length + " changes, " + unreadable + " files unavailable)",
      ...hints.slice(0, 3).map((hint) => "    " + hint),
    ].join("\n");
  } catch {
    return "Test masking advisory unavailable.";
  }
}
