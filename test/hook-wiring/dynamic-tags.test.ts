import { expect, it } from "vitest";
import { bash, decision, git, invoke, sandbox } from "./runtime-fixture.ts";
import path from "node:path";

it.each([
  'git push "$REMOTE" HEAD:refs/heads/topic',
  'git push --repo="$REMOTE"',
  'git -C"$DIR" push origin HEAD:refs/heads/topic',
  'git -C "$DIR" push origin HEAD:refs/heads/topic',
  'git push origin "$SRC":refs/heads/topic',
  'git push --no-follow-tags origin "refs/tags/v$VERSION"',
  'git push --no-follow-tags origin tag "$TAG"',
  'git tag -d "$TAG"',
  'gh release create "$TAG"',
])("H04 denies %s", (command) => {
  const remote = path.join(sandbox, "origin.git");
  git("clone", "-q", "--bare", ".", remote);
  git("remote", "add", "origin", remote);
  git("commit", "--allow-empty", "-qm", "ahead");
  git("tag", "-am", "local", "v1");
  git("config", "push.followTags", "true");
  for (const agent of ["cc", "codex", "agy"] as const) {
    const result = invoke(agent, "pre-bash", bash(agent, command));
    expect.soft(decision(result), JSON.stringify(result.output)).toBe("deny");
    if (command.includes("push") && !command.includes("--no-follow-tags")) {
      expect.soft(JSON.stringify(result.output)).toContain("--no-follow-tags");
    }
  }
});

it("H04 permits remote uncertainty without candidates and when following is disabled", () => {
  git("config", "push.followTags", "true");
  const command = 'git push "$REMOTE" HEAD:refs/heads/topic';
  expect(decision(invoke("cc", "pre-bash", bash("cc", command)))).toBe("allow");
  git("tag", "-am", "local", "v1");
  git("config", "push.followTags", "false");
  expect(decision(invoke("cc", "pre-bash", bash("cc", command)))).toBe("allow");
  for (const dir of ['-C "$DIR"', '-C"$DIR"']) {
    const push = `git ${dir} push --no-follow-tags "$REMOTE" HEAD:refs/heads/topic`;
    expect(decision(invoke("cc", "pre-bash", bash("cc", push)))).toBe("allow");
  }
});

it("H04 distinguishes known sources, unknown sources, and published tags", () => {
  git("config", "push.followTags", "true");
  git("tag", "-am", "local", "v1");
  const remote = path.join(sandbox, "origin.git");
  git("clone", "-q", "--bare", ".", remote);
  git("remote", "add", "origin", remote);
  const branch = 'git push origin "$BRANCH"';
  expect(decision(invoke("cc", "pre-bash", bash("cc", branch)))).toBe("ask");
  git("switch", "--orphan", "other");
  git("commit", "--allow-empty", "-qm", "other");
  git("tag", "-am", "local", "v2");
  const known = 'git push origin main:refs/heads/"$BRANCH"';
  expect(decision(invoke("cc", "pre-bash", bash("cc", known)))).toBe("ask");
  const result = invoke("cc", "pre-bash", bash("cc", branch));
  expect(decision(result)).toBe("deny");
  expect(JSON.stringify(result.output)).toContain("--no-follow-tags");
});

it("H04 does not confuse attached push options with an unknown remote", () => {
  git("config", "push.followTags", "true");
  git("tag", "-am", "published", "v1");
  const remote = path.join(sandbox, "origin.git");
  git("clone", "-q", "--bare", ".", remote);
  git("remote", "add", "origin", remote);
  for (const option of ['-o"$OPT"', '--signed="$MODE"', '--recurse-submodules="$MODE"']) {
    const command = `git push ${option} origin HEAD:refs/heads/topic`;
    expect.soft(decision(invoke("cc", "pre-bash", bash("cc", command))), command).toBe("allow");
  }
  git("tag", "-am", "local", "v2");
  const command = 'git push -o"$OPT" origin HEAD:refs/heads/topic';
  const result = invoke("cc", "pre-bash", bash("cc", command));
  expect(decision(result)).toBe("deny");
  expect(JSON.stringify(result.output)).toContain("refs/tags/v2");
});
