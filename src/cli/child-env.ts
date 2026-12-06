import { availableParallelism } from "node:os";

// This module is exempt from od/no-process-env because it bridges hook and subprocess environment variables.
export function childEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  return { ...process.env, ...extra };
}

export function isGitHubActions(): boolean {
  return process.env.GITHUB_ACTIONS === "true";
}

function enabled(value: string | undefined): boolean {
  return !/^(?:|0|false|no|off)$/i.test(value?.trim() ?? "");
}

export function inCI(): boolean {
  return enabled(process.env.CI) || enabled(process.env.GITHUB_ACTIONS);
}

export function verifySlotEnv(): {
  bypass: boolean;
  capacity: string | undefined;
  directory: string | undefined;
} {
  return {
    bypass: inCI() || process.env["OD_HARNESS_NO_SLOT"] === "1",
    capacity: process.env["OD_HARNESS_VERIFY_SLOTS"],
    directory: process.env["OD_HARNESS_SLOT_DIR"],
  };
}

export function verifyThrottleEnv(
  activeSlots: number,
  ncpu: number = availableParallelism(),
): Record<string, string> {
  if (activeSlots <= 1) return {};
  const perSlot = Math.max(2, Math.floor(ncpu / activeSlots));
  const vitestWorkers = Math.max(2, Math.min(4, perSlot));
  const defaults = {
    GOMAXPROCS: String(perSlot),
    RAYON_NUM_THREADS: String(perSlot),
    UV_THREADPOOL_SIZE: String(perSlot),
    VITEST_MAX_WORKERS: String(vitestWorkers),
    PNPM_WORKSPACE_CONCURRENCY: String(Math.min(3, perSlot)),
  };
  return Object.fromEntries(
    Object.entries(defaults).filter(([name]) => process.env[name] === undefined),
  );
}

export function hookEnv(): { claudeProjectDir: string | undefined; stopBase: string | undefined } {
  return {
    claudeProjectDir: process.env["CLAUDE_PROJECT_DIR"],
    stopBase: process.env["OD_HARNESS_BASE"],
  };
}

export function hookLogMode(): string | undefined {
  return process.env["OD_HARNESS_HOOK_LOG"];
}
