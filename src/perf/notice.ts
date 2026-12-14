import { randomBytes } from "node:crypto";
import {
  lstatSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { sandboxTempDirectories, stateDirectory } from "../hook/runtime/state.ts";
import { describeFinding, duration, object, validId, type Finding } from "./compare.ts";
import { digest } from "./import.ts";

// One private slot per worktree. Concurrent calls may supersede a notice, but
// cannot attach another call's result. Never echo tool output into a prompt.
function slot(cwd: string, dir: string): string {
  return path.join(dir, "perf-" + digest(realpathSync.native(cwd)) + ".json");
}

export function publish(cwd: string, finding: Finding): string {
  const token = randomBytes(16).toString("hex");
  const file = slot(cwd, stateDirectory());
  const temp = file + "." + token;
  writeFileSync(temp, JSON.stringify({ token, finding }), { flag: "wx", mode: 0o600 });
  renameSync(temp, file);
  return "[od-perf:" + token + "]";
}

export function consumeNotice(cwd: string, result: string | null): string | undefined {
  const token = Array.from((result ?? "").slice(-8192).matchAll(/\[od-perf:([0-9a-f]{32})\]/g)).at(
    -1,
  )?.[1];
  if (!token) return;
  for (const temp of [tmpdir(), ...sandboxTempDirectories()]) {
    try {
      const file = slot(cwd, stateDirectory(false, temp));
      const stat = lstatSync(file);
      const age = Date.now() - stat.mtimeMs;
      if (!stat.isFile() || stat.size > 2048 || age < 0 || age > 120000) continue;
      const notice: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (!object(notice) || notice.token !== token || !object(notice.finding)) continue;
      const f = notice.finding;
      if (
        !validId(f.id) ||
        !duration(f.ms) ||
        typeof f.count !== "number" ||
        !Number.isSafeInteger(f.count) ||
        f.count < 1 ||
        (f.previous !== undefined && !duration(f.previous))
      )
        continue;
      unlinkSync(file);
      return describeFinding({
        id: f.id,
        ms: f.ms,
        count: f.count,
        budget: f.budget === true,
        busy: f.busy === true,
        ...(f.previous !== undefined && { previous: f.previous }),
      });
    } catch {
      // A stale or unavailable notice never overrides existing post-tool feedback.
      continue;
    }
  }
}
