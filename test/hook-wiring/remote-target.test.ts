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
  const preview = dryRun(args);
  expect(preview.includes(":refs/heads/main\t"), preview).toBe(toMain);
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
    git("config", "remote.origin.push", "refs/heads/topic:refs/heads/feature");
    expectPush("--no-follow-tags origin topic", false);
    // The hook does not evaluate wildcard mappings. It asks for an explicit destination.
    git("config", "remote.origin.push", "refs/heads/*:refs/heads/x/*");
    expect(dryRun("--no-follow-tags origin topic")).toContain(
      "refs/heads/topic:refs/heads/x/topic",
    );
    expectMapped("git push --no-follow-tags origin topic");
    git("config", "remote.origin.push", "refs/heads/topic");
    git("config", "push.default", "upstream");
    expectPush("--no-follow-tags origin topic", true);
  });

  it("122-P2-2 denies a dynamic remote that remote.<name>.push could map", () => {
    setup();
    git("config", "remote.origin.push", "refs/heads/topic:refs/heads/main");
    const result = invoke("cc", "pre-bash", bash("cc", 'git push --no-follow-tags "$R" topic'));
    expect(decision(result)).toBe("deny");
    expect(JSON.stringify(result.output)).toContain("HEAD:refs/heads/<branch>");
  });
});

function decisions(command: string): unknown[] {
  return (["cc", "codex", "agy"] as const).map((agent) => {
    const result = invoke(agent, "pre-bash", bash(agent, command));
    expect(result.status).toBe(0);
    return decision(result);
  });
}

// Every agent denies with the hint to push an explicit destination.
function expectMapped(command: string): void {
  for (const agent of ["cc", "codex", "agy"] as const) {
    const result = invoke(agent, "pre-bash", bash(agent, command));
    expect(result.status).toBe(0);
    expect.soft(decision(result), JSON.stringify(result.output)).toBe("deny");
    expect.soft(JSON.stringify(result.output)).toContain("HEAD:refs/heads/<branch>");
  }
}

function dryRun(args: string): string {
  return execFileSync("git", ["push", "--dry-run", "--porcelain", ...args.split(" ")], {
    cwd: root,
    encoding: "utf8",
  });
}

describe("PR142 review regressions", () => {
  it.each(["upstream", "remote.<name>.push"])(
    "P1-1 checks followed tags against the %s destination, not the source's namesake",
    (mapping) => {
      setup();
      const origin = path.join(sandbox, "origin.git");
      if (mapping === "upstream") {
        git("config", "push.default", "upstream");
        git("config", "branch.topic.merge", "refs/heads/feature");
      } else {
        git("config", "remote.origin.push", "refs/heads/topic:refs/heads/feature");
      }
      git("config", "push.followTags", "true");
      git("config", "remote.origin.promisor", "false");
      // The remote's old topic is the only ref that reaches v99. Git replaces feature instead.
      git("-C", origin, "update-ref", "refs/heads/topic", "refs/heads/main");
      git("-C", origin, "update-ref", "-d", "refs/heads/main");
      git("tag", "-am", "release", "v99", "main");
      const unrelated = execFileSync("git", ["commit-tree", "-m", "unrelated", "HEAD^{tree}"], {
        cwd: root,
        encoding: "utf8",
      }).trim();
      git("update-ref", "refs/heads/topic", unrelated);
      const preview = dryRun("origin topic");
      expect(preview).toContain("refs/heads/topic:refs/heads/feature");
      expect(preview).toContain("refs/tags/v99:refs/tags/v99");
      expect(decisions("git push origin topic")).toEqual(["deny", "deny", "deny"]);
      expect(decisions("git push origin topic:refs/heads/feature")).toEqual([
        "deny",
        "deny",
        "deny",
      ]);
      expect(decisions("git push --no-follow-tags origin topic")).toEqual([
        "allow",
        "allow",
        "allow",
      ]);
    },
  );

  it("P1-2 picks the branch over a weaker namesake like Git does", () => {
    setup();
    git("config", "push.default", "upstream");
    git("update-ref", "refs/remotes/topic/HEAD", "main");
    expectPush("--no-follow-tags origin topic", true);
    git("update-ref", "-d", "refs/remotes/topic/HEAD");
    git("branch", "origin/topic", "topic");
    git("update-ref", "refs/remotes/origin/topic", "main");
    git("config", "branch.origin/topic.remote", "origin");
    git("config", "branch.origin/topic.merge", "refs/heads/main");
    expectPush("--no-follow-tags origin origin/topic", true);
  });

  it("P1-3 denies a mappable refspec in a dynamic directory even without tag following", () => {
    setup();
    git("config", "push.default", "upstream");
    expect(dryRun("--no-follow-tags origin topic")).toContain("refs/heads/topic:refs/heads/main");
    expect(decisions('git -C "$DIR" push --no-follow-tags origin topic')).toEqual([
      "deny",
      "deny",
      "deny",
    ]);
    // A fully qualified destination does not depend on the configuration.
    expect(decisions('git -C "$DIR" push --no-follow-tags origin topic:refs/heads/topic')).toEqual([
      "allow",
      "allow",
      "allow",
    ]);
  });

  it("P2-1 asks for an explicit destination instead of guessing how Git maps +topic", () => {
    setup();
    git("config", "push.default", "upstream");
    expect(dryRun("--no-follow-tags origin +topic")).toContain("refs/heads/topic:refs/heads/topic");
    expectMapped("git push --no-follow-tags origin +topic");
    // Without a configured mapping Git force-pushes topic to topic, which only needs confirmation.
    git("config", "push.default", "current");
    expect(decisions("git push --no-follow-tags origin +topic")).toEqual(["ask", "allow", "allow"]);
    git("config", "push.default", "upstream");
    expect(dryRun("--no-follow-tags --force origin topic")).toContain(
      "refs/heads/topic:refs/heads/main",
    );
    expect(decisions("git push --no-follow-tags --force origin topic")).toEqual([
      "deny",
      "deny",
      "deny",
    ]);
  });
});

describe("PR142 second review regressions", () => {
  it.each(["topic$&", "topic$$"])("R2 P1-1 resolves the branch %s literally", (branch) => {
    setup();
    git("config", "push.default", "upstream");
    git("branch", branch);
    git("config", `branch.${branch}.remote`, "origin");
    git("config", `branch.${branch}.merge`, "refs/heads/main");
    const args = ["push", "--dry-run", "--porcelain", "--no-follow-tags", "origin", branch];
    expect(execFileSync("git", args, { cwd: root, encoding: "utf8" })).toContain(
      `refs/heads/${branch}:refs/heads/main`,
    );
    expect(decisions(`git push --no-follow-tags origin '${branch}'`)).toEqual([
      "deny",
      "deny",
      "deny",
    ]);
  });

  it("R2 P1-2 does not skip a mapping for a real +topic branch", () => {
    setup();
    git("config", "push.default", "upstream");
    git("branch", "+topic");
    git("config", "branch.+topic.remote", "origin");
    git("config", "branch.+topic.merge", "refs/heads/main");
    expect(dryRun("--no-follow-tags origin +topic")).toContain("refs/heads/topic:refs/heads/main");
    expectMapped("git push --no-follow-tags origin +topic");
    expectMapped('git -C "$DIR" push --no-follow-tags origin +topic');
    const payload = {
      ...bash("codex", "git push --no-follow-tags origin +topic"),
      tool_target_is_remote: true,
    };
    expect(decision(invoke("codex", "pre-bash", payload))).toBe("deny");
    git("config", "push.default", "current");
    git("config", "remote.origin.push", "refs/heads/+topic:refs/heads/main");
    expect(dryRun("--no-follow-tags origin +topic")).toContain("refs/heads/+topic:refs/heads/main");
    expectMapped("git push --no-follow-tags origin +topic");
  });

  it("R2 P1-3 keeps a remote branch that a nested destination does not replace", () => {
    setup();
    const origin = path.join(sandbox, "origin.git");
    git("config", "push.default", "upstream");
    git("-C", origin, "update-ref", "refs/heads/feature", "refs/heads/main");
    git("-C", origin, "update-ref", "-d", "refs/heads/main");
    git("tag", "-am", "release", "v99", "main");
    const unrelated = execFileSync("git", ["commit-tree", "-m", "unrelated", "HEAD^{tree}"], {
      cwd: root,
      encoding: "utf8",
    }).trim();
    git("update-ref", "refs/heads/topic", unrelated);
    git("config", "branch.topic.merge", "refs/heads/refs/heads/feature");
    git("config", "push.followTags", "true");
    const preview = dryRun("origin topic");
    expect(preview).toContain("refs/heads/topic:refs/heads/refs/heads/feature");
    expect(preview).toContain("refs/tags/v99:refs/tags/v99");
    expect(decisions("git push origin topic")).toEqual(["deny", "deny", "deny"]);
    git("config", "--unset", "branch.topic.merge");
    git("config", "remote.origin.push", "refs/heads/topic:refs/heads/refs/heads/feature");
    expect(decisions("git push origin topic")).toEqual(["deny", "deny", "deny"]);
  });

  it.each(["+refs/heads/topic:v99", "+refs/heads/topic:refs/tags/v99"])(
    "R2 P1-4 never lets %s overwrite a release tag",
    (mapping) => {
      setup();
      const origin = path.join(sandbox, "origin.git");
      git(
        "-C",
        origin,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=test@example.invalid",
        "tag",
        "-am",
        "release",
        "v99",
        "main",
      );
      git("config", "remote.origin.push", mapping);
      expect(dryRun("--no-follow-tags origin topic")).toContain("refs/heads/topic:refs/tags/v99");
      expect(decisions("git push --no-follow-tags origin topic")).toEqual(["deny", "deny", "deny"]);
      // An explicit branch destination still works.
      expect(decisions("git push --no-follow-tags origin HEAD:refs/heads/topic")).toEqual([
        "allow",
        "allow",
        "allow",
      ]);
    },
  );
});

describe("PR142 third review regressions", () => {
  it("R3 P1-1 treats a remote.<name>.push entry without a destination as unknown", () => {
    setup();
    git("config", "push.default", "simple");
    git("config", "--add", "remote.origin.push", "refs/heads/topic");
    git("config", "--add", "remote.origin.push", "refs/heads/topic:refs/heads/main");
    expect(dryRun("--no-follow-tags origin topic")).toContain("refs/heads/topic:refs/heads/main");
    expectMapped("git push --no-follow-tags origin topic");
  });

  it("R3 P1-2 treats a negative entry anywhere in the list as unknown", () => {
    setup();
    git("config", "push.default", "upstream");
    git("config", "--add", "remote.origin.push", "refs/heads/topic:refs/heads/feature");
    git("config", "--add", "remote.origin.push", "^refs/heads/topic");
    expect(dryRun("--no-follow-tags origin topic")).toContain("refs/heads/topic:refs/heads/main");
    expectMapped("git push --no-follow-tags origin topic");
    // Plain literal entries alone still resolve, and an unrelated plain entry does not block.
    git("config", "--unset-all", "remote.origin.push");
    git("config", "--add", "remote.origin.push", "refs/heads/other:refs/heads/other");
    git("config", "--add", "remote.origin.push", "refs/heads/topic:refs/heads/feature");
    expect(dryRun("--no-follow-tags origin topic")).toContain(
      "refs/heads/topic:refs/heads/feature",
    );
    expect(decisions("git push --no-follow-tags origin topic")).toEqual([
      "allow",
      "allow",
      "allow",
    ]);
  });
});
