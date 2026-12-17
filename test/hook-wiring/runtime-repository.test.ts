import { renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { HARNESS_CONFIG } from "../../src/cli/config.ts";
import {
  bash,
  decision,
  edit,
  git,
  hooks,
  invoke,
  root,
  sandbox,
  stop,
  write,
} from "./runtime-fixture.ts";

const policy = {
  denyFiles: ["guard.txt"],
  integrationBranches: ["frozen"],
  stopCommand: [process.execPath, "-e", "process.exit(1)"],
};

function trackedConfig(): void {
  hooks(policy);
  git("add", HARNESS_CONFIG);
  git("commit", "-qm", "project policy");
}

function linkedWorktree(): string {
  trackedConfig();
  hooks({});
  const linked = path.join(sandbox, "linked");
  git("worktree", "add", "-qb", "linked", linked);
  return linked;
}

it("denies edits when only the linked worktree root query exits 128", () => {
  const linked = linkedWorktree();
  // Git for Windows hides this file, so opening it with the default write flag fails.
  renameSync(path.join(linked, ".git"), path.join(linked, ".git-away"));
  const payload = {
    ...edit("cc", "guard.txt"),
    cwd: path.join(linked, "src"),
    hook_event_name: "PreToolUse",
  };
  expect(decision(invoke("cc", "pre-edit", payload))).toBe("deny");
});

it("warns and retries a dirty linked worktree after its root query recovers", () => {
  const linked = linkedWorktree();
  const pointer = path.join(linked, ".git");
  const saved = path.join(linked, ".git-away");
  writeFileSync(path.join(linked, "changed.txt"), "changed");
  invoke("cc", "post-tool", { ...edit("cc", "changed.txt"), cwd: linked });
  renameSync(pointer, saved);
  expect(invoke("cc", "stop", stop("cc")).output["systemMessage"]).toContain("NOT VERIFIED");
  renameSync(saved, pointer);
  expect(decision(invoke("cc", "stop", stop("cc")))).toBe("block");
});

it.each(["cc", "codex", "agy"] as const)(
  "denies writes and pushes after tracked config disappears for %s",
  (agent) => {
    trackedConfig();
    rmSync(path.join(root, HARNESS_CONFIG));
    const writeFile =
      agent === "codex"
        ? invoke(agent, "pre-bash", {
            ...edit(agent),
            tool_input: {
              command: "*** Begin Patch\n*** Add File: guard.txt\n+new\n*** End Patch",
            },
          })
        : invoke(agent, "pre-edit", edit(agent, "guard.txt"));
    const push = invoke(agent, "pre-bash", bash(agent, "git push --no-follow-tags origin frozen"));
    for (const result of [writeFile, push]) {
      expect(decision(result)).toBe("deny");
      expect(JSON.stringify(result.output)).toContain(HARNESS_CONFIG);
    }
  },
);

it.each(["cc", "codex", "agy"] as const)(
  "warns at Stop until the tracked config is restored for %s",
  (agent) => {
    trackedConfig();
    write("src/example.ts", "export const version = 2;\n");
    invoke(agent, "post-tool", edit(agent));
    rmSync(path.join(root, HARNESS_CONFIG));
    const result = invoke(agent, "stop", stop(agent));
    expect(decision(result)).toBe("allow");
    expect(agent === "agy" ? result.stderr : result.output["systemMessage"]).toContain(
      HARNESS_CONFIG,
    );
    git("restore", HARNESS_CONFIG);
    expect(decision(invoke(agent, "stop", stop(agent)))).toBe(
      agent === "agy" ? "continue" : "block",
    );
  },
);

it("checks both the index and HEAD when a config is missing", () => {
  hooks(policy);
  git("add", HARNESS_CONFIG);
  rmSync(path.join(root, HARNESS_CONFIG));
  const payload = edit("cc");
  const run = () => decision(invoke("cc", "pre-edit", payload));
  expect(run()).toBe("deny");
  git("commit", "-qm", "project policy");
  git("add", "-u");
  expect(run()).toBe("deny");
  git("commit", "-qm", "remove policy");
  expect(run()).toBe("allow");
});

it("keeps optional config optional, including before the first commit", () => {
  git("switch", "--orphan", "fresh");
  hooks(policy);
  const payload = bash("cc", "printf x > guard.txt");
  const run = () => decision(invoke("cc", "pre-bash", payload));
  expect(run()).toBe("deny");
  rmSync(path.join(root, HARNESS_CONFIG));
  expect(run()).toBe("allow");
});

it("checks missing policy in both active and remembered worktrees", () => {
  const linked = linkedWorktree();
  writeFileSync(path.join(linked, "changed.txt"), "changed");
  rmSync(path.join(linked, HARNESS_CONFIG));
  expect(decision(invoke("cc", "pre-edit", { ...edit("cc"), cwd: linked }))).toBe("deny");
  invoke("cc", "post-tool", { ...edit("cc", "changed.txt"), cwd: linked });
  expect(invoke("cc", "stop", stop("cc")).output["systemMessage"]).toContain(HARNESS_CONFIG);
  git("-C", linked, "restore", HARNESS_CONFIG);
  expect(decision(invoke("cc", "stop", stop("cc")))).toBe("block");
});

it("does not assume config is optional when the index is unreadable", () => {
  trackedConfig();
  rmSync(path.join(root, HARNESS_CONFIG));
  write(".git/index", "corrupt");
  const result = invoke("cc", "pre-edit", edit("cc"));
  expect(decision(result)).toBe("deny");
  expect(JSON.stringify(result.output)).toContain("Git ls-files failed");
});
