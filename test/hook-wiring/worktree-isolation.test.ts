import { spawnSync } from "node:child_process";
import { realpathSync, symlinkSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { HARNESS_CONFIG } from "../../src/cli/config.ts";
import { hasUnverifiedStop } from "../../src/hook/runtime/state.ts";
import {
  bash,
  decision,
  edit,
  git,
  hooks,
  invocation,
  invoke,
  root,
  sandbox,
  standaloneVerify,
  stop,
  tmp,
  write,
} from "./runtime-fixture.ts";

const file = "oxlint-suppressions.json";
const command = "node script.mjs";

function setup(dir = path.join(sandbox, "linked")): string {
  hooks({ stopCommand: [process.execPath, "-e", "console.error(process.cwd()); process.exit(1)"] });
  write(file, "{}");
  git("add", HARNESS_CONFIG, file);
  git("commit", "-qm", "policy and baseline");
  git("worktree", "add", "-qb", "linked", dir);
  return dir;
}

function change(dir: string): void {
  writeFileSync(path.join(dir, "changed.txt"), "changed");
  invoke("cc", "post-tool", { ...edit("cc", "changed.txt"), cwd: dir });
}

function disconnect(linked: string): () => void {
  const pointer = path.join(linked, ".git");
  const saved = path.join(sandbox, "saved-pointer");
  renameSync(pointer, saved);
  return () => renameSync(saved, pointer);
}

function unverified(dir: string): boolean {
  for (const key of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(key, tmp);
  try {
    return hasUnverifiedStop(dir);
  } finally {
    vi.unstubAllEnvs();
  }
}

it("keeps the project check and linked protection when a shell removes linked policy and changes directory", () => {
  const linked = setup();
  expect(decision(invoke("cc", "pre-bash", bash("cc", command, linked)))).toBe("allow");
  rmSync(path.join(linked, HARNESS_CONFIG));
  writeFileSync(path.join(linked, file), "{ }");
  write("src/example.ts", "changed");
  const post = invoke("cc", "post-tool", bash("cc", command));
  expect.soft(post.output["systemMessage"]).toContain(file);
  const before = invoke("cc", "stop", stop("cc"));
  expect.soft(decision(before)).toBe("block");
  expect.soft(before.output["reason"]).toContain("Stop check failed");
  expect.soft(before.output["reason"]).toContain(HARNESS_CONFIG);
  git("-C", linked, "restore", HARNESS_CONFIG);
  const after = invoke("cc", "stop", stop("cc"));
  expect(decision(after)).toBe("block");
  expect(after.output["reason"]).toContain(file);
});

it("reports a broken linked root once when PostToolUse stays in the same worktree", () => {
  const linked = realpathSync.native(setup());
  const payload = bash("cc", command, linked);
  expect(decision(invoke("cc", "pre-bash", payload))).toBe("allow");
  disconnect(linked);
  const post = invoke("cc", "post-tool", payload);
  expect(post.status).toBe(0);
  expect(post.output["systemMessage"]).toBe(
    `NOT VERIFIED: ${linked}: Git could not resolve the linked worktree root`,
  );
});

it("keeps the broken root warning when PostToolUse has no pending snapshot", () => {
  const linked = setup();
  disconnect(linked);
  const post = invoke("cc", "post-tool", bash("cc", command, linked));
  expect(post.output["systemMessage"]).toContain(
    "NOT VERIFIED: Git could not resolve the linked worktree root",
  );
});

it("commits both shell snapshots when linked Git breaks before returning to the project", () => {
  const linked = setup();
  expect(decision(invoke("cc", "pre-bash", bash("cc", command, linked)))).toBe("allow");
  const restore = disconnect(linked);
  writeFileSync(path.join(linked, "changed.txt"), "changed");
  write("src/example.ts", "changed");
  expect(invoke("cc", "post-tool", bash("cc", command)).output["systemMessage"]).toContain(
    "NOT VERIFIED",
  );
  const before = invoke("cc", "stop", stop("cc"));
  expect.soft(decision(before)).toBe("block");
  expect.soft(before.output["reason"]).toContain("Stop check failed");
  restore();
  const after = invoke("cc", "stop", stop("cc"));
  expect(decision(after)).toBe("block");
  expect(after.output["reason"]).toContain("linked");
});

it.each(["project", "linked"])(
  "checks a dirty project when Stop runs in the %s directory with a broken link",
  (cwd) => {
    const linked = setup();
    change(root);
    change(linked);
    const restore = disconnect(linked);
    const first = invoke("cc", "stop", { ...stop("cc"), cwd: cwd === "linked" ? linked : root });
    expect.soft(decision(first)).toBe("block");
    expect.soft(first.output["reason"]).toContain("NOT VERIFIED");
    restore();
    expect.soft(unverified(linked)).toBe(true);
    expect(decision(invoke("cc", "stop", stop("cc")))).toBe("block");
    expect(unverified(linked)).toBe(false);
  },
);

it("skips a pruned worktree even when its directory remains", () => {
  const linked = setup();
  change(linked);
  disconnect(linked);
  git("worktree", "prune", "--expire", "now");
  expect(invoke("cc", "stop", stop("cc")).output).toEqual({});
  change(root);
  expect(decision(invoke("cc", "stop", stop("cc")))).toBe("block");
});

it("checks another linked worktree even when the first has lost its configuration", () => {
  const linked = setup();
  const other = path.join(sandbox, "healthy");
  git("worktree", "add", "-qb", "other", other);
  change(linked);
  change(other);
  rmSync(path.join(linked, HARNESS_CONFIG));
  const result = invoke("cc", "stop", { ...stop("cc"), cwd: linked });
  expect(decision(result)).toBe("block");
  expect(result.output["reason"]).toContain("healthy");
  expect(result.output["reason"]).toContain(HARNESS_CONFIG);
});

it("retains the protected snapshot until a broken worktree can be inspected", () => {
  const linked = setup();
  expect(decision(invoke("cc", "pre-bash", bash("cc", command, linked)))).toBe("allow");
  const restore = disconnect(linked);
  writeFileSync(path.join(linked, file), "{ }");
  invoke("cc", "post-tool", bash("cc", command));
  expect.soft(invoke("cc", "stop", stop("cc")).output["systemMessage"]).toContain("NOT VERIFIED");
  restore();
  expect(invoke("cc", "stop", stop("cc")).output["reason"]).toContain(file);
});

it.each(["nested", "sibling"])(
  "uses project policy from the bare directory of a %s worktree",
  (layout) => {
    const bare = path.join(sandbox, "bare.git");
    git("clone", "--bare", "-q", ".", bare);
    const checkout = path.join(layout === "nested" ? bare : sandbox, "main");
    git("-C", bare, "worktree", "add", "-q", checkout, "main");
    symlinkSync(path.join(root, "node_modules"), path.join(checkout, "node_modules"), "junction");
    const notes = path.join(bare, "notes");
    mkdirSync(notes);
    const { executable, args, options } = invocation("cc", "pre-bash", checkout);
    for (const cwd of [bare, notes]) {
      const result = spawnSync(executable, args, {
        ...options,
        env: { ...options.env, CLAUDE_PROJECT_DIR: checkout },
        input: JSON.stringify(bash("cc", "echo ok", cwd)),
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe("");
    }
  },
);

it("rejects a nested worktree whose missing pointer makes Git report the parent", () => {
  const linked = setup(path.join(root, ".claude/worktrees/feature"));
  hooks({});
  change(linked);
  const restore = disconnect(linked);
  const payload = { ...edit("cc"), cwd: path.join(linked, "src") };
  expect.soft(decision(invoke("cc", "pre-edit", payload))).toBe("deny");
  expect.soft(invoke("cc", "stop", stop("cc")).output["systemMessage"]).toContain("NOT VERIFIED");
  restore();
  expect(decision(invoke("cc", "stop", stop("cc")))).toBe("block");
});

it("uses the launch policy in Git metadata and nested bare fixtures", () => {
  const bare = path.join(root, "fixtures/bare.git");
  git("init", "--bare", "-q", bare);
  for (const cwd of [bare, path.join(root, ".git")]) {
    expect(decision(invoke("cc", "pre-bash", bash("cc", "echo ok", cwd)))).toBe("allow");
  }
});

it("records a missing project policy for standalone verify until Stop retries", () => {
  setup();
  change(root);
  rmSync(path.join(root, HARNESS_CONFIG));
  expect(invoke("cc", "stop", stop("cc")).output["systemMessage"]).toContain(HARNESS_CONFIG);
  expect.soft(unverified(root)).toBe(true);
  expect.soft(standaloneVerify("--quick").stderr).toContain("NOT VERIFIED:");
  git("restore", HARNESS_CONFIG);
  expect(decision(invoke("cc", "stop", stop("cc")))).toBe("block");
  expect(unverified(root)).toBe(false);
});
