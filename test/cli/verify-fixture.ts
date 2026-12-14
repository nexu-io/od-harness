import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import { childEnv } from "../../src/cli/child-env.ts";
import type { VerifyReport } from "../../src/cli/report.ts";
import { repo } from "./repo-fixture.ts";

export const cli: string = fileURLToPath(new URL("../../src/cli/index.ts", import.meta.url));

export function run(args: string[], actions = false): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: repo.dir,
    encoding: "utf8",
    env: childEnv({
      OD_HARNESS_BASE: "HEAD",
      GITHUB_ACTIONS: String(actions),
      OD_HARNESS_NO_SLOT: "1",
    }),
  });
}

export function verify(args: string[], expected: number): VerifyReport {
  const result = run(["verify", ...args]);
  expect(result.status, result.stderr || result.stdout).toBe(expected);
  expect(result.stderr).toBe("");
  return JSON.parse(result.stdout) as VerifyReport;
}

export function expectVerifyError(args: string[], message: string): void {
  const result = run(["verify", ...args]);
  expect(result.status).toBe(2);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain(message);
}

export function config(settings: object): void {
  repo.write(".harness/config.json", JSON.stringify({ verify: settings }));
}
