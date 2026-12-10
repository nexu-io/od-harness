import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { HookIO } from "../../src/hook/runtime/io.ts";
import { followedTags, pushReads, pushTargets } from "../../src/hook/runtime/push.ts";

let root: string;

function git(...args: string[]): void {
  execFileSync("git", args, { cwd: root });
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "od-harness-push-reads-")));
  git("init", "-q", "-b", "main");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "user.name", "fixture");
  git("config", "push.default", "current");
  git("commit", "--allow-empty", "-qm", "initial");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function counted(): { io: HookIO; calls: string[] } {
  const io = new HookIO(30_000);
  const calls: string[] = [];
  const run = io.git.bind(io);
  io.git = (cwd, args, ...rest) => {
    calls.push(args.join(" "));
    return run(cwd, args, ...rest);
  };
  return { io, calls };
}

it("reads the work tree check, branch and config once for both push checks of one decision", () => {
  const { io, calls } = counted();
  const reads = pushReads(io);
  expect(pushTargets(reads, root, null, true)).toEqual([
    { dstBranch: "main", isTag: false, isForce: false, isDelete: false },
  ]);
  expect(followedTags(reads, root, null, null)).toEqual([]);
  expect(calls).toEqual([
    "rev-parse --is-inside-work-tree",
    "symbolic-ref --quiet HEAD",
    "config --includes --null --list",
  ]);
});

it("reads the repository again for a new decision", () => {
  const { io, calls } = counted();
  expect(pushTargets(pushReads(io), root, null, true)[0]?.dstBranch).toBe("main");
  git("switch", "-qc", "feature");
  git("config", "push.followTags", "true");
  expect(pushTargets(pushReads(io), root, null, true)[0]?.dstBranch).toBe("feature");
  expect(followedTags(pushReads(io), root, null, null)).toEqual([]);
  expect(calls.filter((call) => call.startsWith("config "))).toHaveLength(3);
});
