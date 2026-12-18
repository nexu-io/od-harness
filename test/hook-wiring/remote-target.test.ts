import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { bash, decision, git, invoke, root, sandbox, tmp, write } from "./runtime-fixture.ts";

it("H11 isolates a remote HEAD push from host branch changes", () => {
  const payload = bash("codex", "git push --no-follow-tags origin HEAD");
  git("branch", "feature");
  for (const branch of ["feature", "main"]) {
    git("switch", "-q", branch);
    for (const flag of [true, false, null, undefined]) {
      const result = invoke("codex", "pre-bash", { ...payload, tool_target_is_remote: flag });
      expect(result.status).toBe(0);
      expect(decision(result)).toBe(flag || branch === "main" ? "deny" : "allow");
      if (flag) expect(JSON.stringify(result.output)).toMatch(/remote/i);
    }
  }
});

it("H11 does not record host snapshots as evidence for remote commands", () => {
  const payload = { ...bash("codex", "git status"), tool_target_is_remote: true };
  const pre = invoke("codex", "pre-bash", payload);
  expect(pre.status).toBe(0);
  expect(decision(pre)).toBe("allow");
  const post = invoke("codex", "post-tool", payload);
  expect(post.status).toBe(0);
  expect(JSON.stringify(post.output)).toContain("NOT VERIFIED");
  expect(
    readdirSync(tmp, { encoding: "utf8", recursive: true }).some((file) =>
      /codex-.*\.json$/.test(file),
    ),
  ).toBe(false);
});

it("keeps the host notice after the remote PostToolUse warning", () => {
  // Only Codex sends the remote flag. Simulate a host notice at the repository
  // boundary until Codex has a native source of repository notices.
  const runtime = new URL("../../src/hook/runtime/index.ts", import.meta.url);
  const repository = new URL("./repository.ts", runtime);
  write(
    "node_modules/@opendesignai/harness/hook.mjs",
    `import { registerHooks } from "node:module";
    registerHooks({
      load(url, context, next) {
        if (url !== ${JSON.stringify(repository.href)}) return next(url, context);
        return { format: "module", shortCircuit: true, source: ${JSON.stringify(`
          export * from "${repository.href}?original";
          import { repositories as resolve } from "${repository.href}?original";
          export function repositories(...args) {
            return { ...resolve(...args), notice: "Host configuration notice." };
          }
        `)} };
      }
    });
    export const { runHook } = await import(${JSON.stringify(runtime.href)});`,
  );
  const post = invoke("codex", "post-tool", {
    ...bash("codex", "git status"),
    tool_target_is_remote: true,
  });
  expect(post.status).toBe(0);
  expect(post.output["systemMessage"]).toBe(
    "NOT VERIFIED: host checks cannot verify changes in a remote workspace.\nHost configuration notice.",
  );
});

function setup(): void {
  git("clone", "-q", "--bare", ".", path.join(sandbox, "origin.git"));
  git("remote", "add", "origin", path.join(sandbox, "origin.git"));
  git("switch", "-qc", "topic");
  git("config", "branch.topic.remote", "origin");
  git("config", "branch.topic.merge", "refs/heads/main");
}

// Compare with what Git itself would update, then with every agent and a remote workspace.
function expectPush(args: string, toMain: boolean): void {
  const dryRun = execFileSync("git", ["push", "--dry-run", "--porcelain", ...args.split(" ")], {
    cwd: root,
    encoding: "utf8",
  });
  expect(dryRun.includes(":refs/heads/main\t"), dryRun).toBe(toMain);
  for (const agent of ["cc", "codex", "agy"] as const) {
    const result = invoke(agent, "pre-bash", bash(agent, `git push ${args}`));
    expect(result.status).toBe(0);
    expect.soft(decision(result), JSON.stringify(result.output)).toBe(toMain ? "deny" : "allow");
  }
  const payload = { ...bash("codex", `git push ${args}`), tool_target_is_remote: true };
  expect(decision(invoke("codex", "pre-bash", payload))).toBe("deny");
}

describe("explicit branch refspecs that the host config maps elsewhere", () => {
  it.each(["upstream", "tracking", "simple", "current"])(
    "122-P2-2 follows branch.<name>.merge with push.default=%s",
    (mode) => {
      setup();
      git("config", "push.default", mode);
      const upstream = mode === "upstream" || mode === "tracking";
      expectPush("--no-follow-tags origin topic", upstream);
      expectPush("--no-follow-tags origin refs/heads/topic", upstream);
    },
  );

  it("122-P2-2 follows a matching remote.<name>.push entry first", () => {
    setup();
    git("config", "remote.origin.push", "refs/heads/topic:refs/heads/main");
    expectPush("--no-follow-tags origin topic", true);
    git("config", "remote.origin.push", "refs/heads/*:refs/heads/x/*");
    expectPush("--no-follow-tags origin topic", false);
    git("config", "remote.origin.push", "refs/heads/topic");
    git("config", "push.default", "upstream");
    expectPush("--no-follow-tags origin topic", true);
  });

  it("122-P2-2 denies a dynamic remote that remote.<name>.push could map", () => {
    setup();
    git("config", "remote.origin.push", "refs/heads/topic:refs/heads/main");
    const result = invoke("cc", "pre-bash", bash("cc", 'git push --no-follow-tags "$R" topic'));
    expect(decision(result)).toBe("deny");
    expect(JSON.stringify(result.output)).toContain("dynamic remote");
  });
});
