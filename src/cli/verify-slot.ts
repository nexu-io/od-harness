import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { verifySlotEnv } from "./child-env.ts";
import { errorCode } from "./fs-errors.ts";

export interface VerifySlot {
  readonly slotIndex: number;
  readonly activeSlots: number;
  readonly maxSlots: number;
  release(): void;
}

const releases = new Set<() => void>();

export function verifySlotCapacity(ncpu: number, override?: string): number {
  const capacity = Number(override);
  return Number.isSafeInteger(capacity) && capacity > 0
    ? capacity
    : Math.max(2, Math.floor(ncpu / 4));
}

function ownerIsGone(file: string): boolean {
  let pid: unknown;
  try {
    pid = (JSON.parse(readFileSync(file, "utf8")) as { pid?: unknown } | null)?.pid;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return true;
    if (error instanceof SyntaxError) return false;
    throw error;
  }
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return errorCode(error) === "ESRCH";
  }
}

function removeEmptySlot(directory: string): void {
  try {
    rmdirSync(directory);
  } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(errorCode(error) ?? "")) throw error;
  }
}

function removeOwner(directory: string, owner: string): void {
  try {
    unlinkSync(path.join(directory, owner));
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
  // A racing acquirer publishes a nonempty directory with a different owner filename.
  removeEmptySlot(directory);
}

function slotOccupied(directory: string, reclaim = false): boolean {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
  const [entry] = entries;
  if (!entry) {
    if (reclaim) removeEmptySlot(directory);
    return false;
  }
  if (entries.length !== 1 || !entry.isFile() || !entry.name.endsWith(".json")) return true;
  if (!ownerIsGone(path.join(directory, entry.name))) return true;
  if (reclaim) removeOwner(directory, entry.name);
  return false;
}

function publishSlot(root: string, directory: string, owner: string): boolean {
  const pending = mkdtempSync(path.join(root, "pending-"));
  let published = false;
  try {
    const fd = openSync(path.join(pending, owner), "wx", 0o600);
    try {
      writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
    } finally {
      closeSync(fd);
    }
    try {
      // Publish the lock and its metadata together. Rename cannot replace an occupied slot.
      renameSync(pending, directory);
      published = true;
      return true;
    } catch (error) {
      const code = errorCode(error);
      if (code === "EEXIST" || code === "ENOTEMPTY") return false;
      if (process.platform === "win32" && code === "EPERM" && existsSync(directory)) return false;
      throw error;
    }
  } finally {
    if (!published) rmSync(pending, { recursive: true, force: true });
  }
}

function releaseOnSignal(signal: "SIGINT" | "SIGTERM"): void {
  for (const release of releases) {
    try {
      release();
    } catch {
      // fail-open: a later verify can reclaim a lock that survives process termination.
    }
  }
  if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
}

function registerRelease(directory: string, owner: string): () => void {
  const release = () => {
    if (!releases.delete(release)) return;
    if (releases.size === 0) {
      process.off("SIGINT", releaseOnSignal);
      process.off("SIGTERM", releaseOnSignal);
    }
    removeOwner(directory, owner);
  };
  if (releases.size === 0) {
    process.on("SIGINT", releaseOnSignal);
    process.on("SIGTERM", releaseOnSignal);
  }
  releases.add(release);
  return release;
}

export async function acquireVerifySlot({
  mode,
  noSlot,
}: {
  mode: "quick" | "default" | "ci";
  noSlot?: boolean;
}): Promise<VerifySlot | undefined> {
  if (mode === "quick" || noSlot) return undefined;
  const env = verifySlotEnv();
  if (env.bypass) return undefined;

  const defaultDirectory =
    typeof process.getuid === "function"
      ? `od-harness-verify-slots-${process.getuid()}`
      : "od-harness-verify-slots";
  const root = path.resolve(env.directory?.trim() || path.join(tmpdir(), defaultDirectory));
  const maxSlots = verifySlotCapacity(availableParallelism(), env.capacity);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const owner = `${randomUUID()}.json`;
  for (;;) {
    for (let slotIndex = 0; slotIndex < maxSlots; slotIndex++) {
      const directory = path.join(root, `slot-${slotIndex}`);
      if (slotOccupied(directory, true) || !publishSlot(root, directory, owner)) continue;
      return {
        slotIndex,
        maxSlots,
        get activeSlots() {
          let entries;
          try {
            entries = readdirSync(root, { withFileTypes: true });
          } catch (error) {
            if (errorCode(error) === "ENOENT") return 1;
            throw error;
          }
          const slots = entries.filter(
            (entry) => entry.isDirectory() && /^slot-\d+$/.test(entry.name),
          );
          if (slots.length === 1) return 1;
          return slots.filter((entry) => slotOccupied(path.join(root, entry.name))).length;
        },
        release: registerRelease(directory, owner),
      };
    }
    await delay(200 + Math.floor(Math.random() * 301));
  }
}
