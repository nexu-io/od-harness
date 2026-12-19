import { execFileSync } from "node:child_process";
import path from "node:path";
import { beforeEach, expect, it } from "vitest";
import { bash, decision, git, invoke, root, sandbox } from "./runtime-fixture.ts";

let remote: string;

beforeEach(() => {
  remote = path.join(sandbox, "origin.git");
  git("branch", "-m", "feature");
  git("clone", "-q", "--bare", ".", remote);
  git("remote", "add", "origin", remote);
  git("tag", "-am", "local", "v1");
  git("config", "push.followTags", "true");
  git("switch", "-q", "--orphan", "other");
  git("commit", "--allow-empty", "-qm", "other");
});

function check(args: string) {
  const dryRun = execFileSync("git", ["push", "--dry-run", "--porcelain", ...args.split(" ")], {
    cwd: root,
    encoding: "utf8",
  });
  const follows = dryRun.includes("refs/tags/v1:refs/tags/v1");
  const command = "git push " + args;
  const result = invoke("cc", "pre-bash", bash("cc", command));
  expect(decision(result), JSON.stringify(result.output)).toBe(
    follows ? "deny" : args.includes("+") ? "ask" : "allow",
  );
  if (follows) expect(JSON.stringify(result.output)).toContain("refs/tags/v1");
  return follows;
}

it.each(["origin :refs/heads/feature", "--delete origin feature", "origin other:refs/heads/topic"])(
  "H02 follows remote history for %s",
  (args) => expect(check(args)).toBe(true),
);

it("H02 excludes the old tip of a replaced branch", () => {
  expect(check("origin +other:refs/heads/feature")).toBe(false);
});

it.each(["+other:heads/feature", "+other:feature"])(
  "128-P2-2 excludes the old tip of a branch replaced through the short name %s",
  (spec) => {
    expect(check(`origin ${spec}`)).toBe(false);
  },
);

it.each(["1k", "0x1", "0k", ""])("H02 uses Git boolean semantics for %j", (value) => {
  git("config", "--add", "push.followTags", value);
  expect(check("origin feature:refs/heads/topic")).toBe(value === "1k" || value === "0x1");
});

it("H02 distinguishes absent objects, known retained refs and fetched commits", () => {
  const child = execFileSync(
    "git",
    [
      "-C",
      remote,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=test@example.invalid",
      "commit-tree",
      "HEAD^{tree}",
      "-p",
      "HEAD",
      "-m",
      "child",
    ],
    { encoding: "utf8" },
  ).trim();
  git("-C", remote, "update-ref", "refs/heads/feature", child);
  const args = "origin other:refs/heads/topic";
  expect(check(args)).toBe(false);
  git("-C", remote, "update-ref", "refs/custom/retained", "HEAD^");
  expect(check(args)).toBe(true);
  git("-C", remote, "update-ref", "-d", "refs/custom/retained");
  git("fetch", "-q", "--no-tags", "origin", "feature");
  expect(check(args)).toBe(true);
});

it("H02 peels retained annotated tags and checks each URL separately", () => {
  git("tag", "-am", "known", "previous", "feature");
  const second = path.join(sandbox, "second.git");
  git("clone", "-q", "--bare", ".", second);
  git("-C", second, "update-ref", "-d", "refs/tags/v1");
  git("-C", second, "update-ref", "-d", "refs/heads/feature");
  git("-C", remote, "tag", "v1");
  git("remote", "set-url", "--add", "--push", "origin", remote);
  git("remote", "set-url", "--add", "--push", "origin", second);
  expect(check("origin other:refs/heads/topic")).toBe(true);
  git("-C", second, "update-ref", "-d", "refs/tags/previous");
  expect(check("origin other:refs/heads/topic")).toBe(false);
});

it("H02 follows nested release tag names across path separators", () => {
  git("tag", "-d", "v1");
  git("tag", "-am", "nested", "v2/nested", "feature");
  const args = ["origin", "other:refs/heads/topic"];
  const dryRun = execFileSync("git", ["push", "--dry-run", "--porcelain", ...args], {
    cwd: root,
    encoding: "utf8",
  });
  expect(dryRun).toContain("refs/tags/v2/nested:refs/tags/v2/nested");
  const result = invoke("cc", "pre-bash", bash("cc", "git push " + args.join(" ")));
  expect(decision(result)).toBe("deny");
  expect(JSON.stringify(result.output)).toContain("refs/tags/v2/nested");
});

it("H02 rejects an invalid boolean before attempting any remote reads", () => {
  git("config", "push.followTags", "invalid");
  const result = invoke("cc", "pre-bash", bash("cc", "git push origin other"));
  expect(decision(result)).toBe("deny");
  expect(JSON.stringify(result.output)).toContain("Git config failed");
});

it.each(["-n origin other", "--dry-run origin other", "-vnu origin feature"])(
  "R3-02 permits previews of followed tags with %s",
  (args) => {
    const preview = execFileSync("git", ["push", "--porcelain", ...args.split(" ")], {
      cwd: root,
      encoding: "utf8",
    });
    expect(preview).toContain("refs/tags/v1:refs/tags/v1");
    expect(
      execFileSync("git", ["-C", remote, "for-each-ref", "--format=%(refname)"], {
        encoding: "utf8",
      }).trim(),
    ).toBe("refs/heads/feature");
    for (const agent of ["cc", "codex", "agy"] as const) {
      const result = invoke(agent, "pre-bash", bash(agent, "git push " + args));
      expect(result.status).toBe(0);
      expect.soft(decision(result), JSON.stringify(result.output)).toBe("allow");
    }
  },
);

it.each(["--porcelain origin other", "-n --no-dr origin other", "origin --end-of-options -n"])(
  "R3-02 still blocks a tag write with %s",
  (args) => {
    git("update-ref", "refs/heads/-n", "HEAD");
    const result = invoke("cc", "pre-bash", bash("cc", "git push " + args));
    expect(decision(result)).toBe("deny");
    expect(JSON.stringify(result.output)).toContain("refs/tags/v1");
    // Confirm the write independently against the disposable bare remote.
    git("push", ...args.split(" "));
    git("-C", remote, "show-ref", "--verify", "refs/tags/v1");
  },
);
