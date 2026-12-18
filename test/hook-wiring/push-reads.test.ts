import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HookIO } from "../../src/hook/runtime/io.ts";
import { protectedSnapshot } from "../../src/hook/runtime/protected.ts";
import {
  followedTags,
  mappedTargets,
  pushReads,
  pushTargets,
} from "../../src/hook/runtime/push.ts";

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

describe("real Git reads", () => {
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

  it("resolves both Git directories once and stamps shared metadata only once", () => {
    const { io, calls } = counted();
    const snapshot = protectedSnapshot(io, { root, projectRoot: root, config: {} }, "linux");
    expect(snapshot[".git/config"]).toBeDefined();
    expect(snapshot["common Git directory/config"]).toBeUndefined();
    expect(calls.filter((call) => call.startsWith("rev-parse"))).toEqual([
      "rev-parse --path-format=absolute --git-dir --git-common-dir",
    ]);
  });

  it("stamps both worktree and common metadata with a single rev-parse", () => {
    const linked = path.join(root, "linked tree");
    git("worktree", "add", "-q", "--detach", linked);
    const dir = execFileSync("git", ["rev-parse", "--absolute-git-dir"], {
      cwd: linked,
      encoding: "utf8",
    }).trimEnd();
    writeFileSync(path.join(dir, "config.worktree"), "[test]\nvalue = local\n");
    const { io, calls } = counted();
    const snapshot = protectedSnapshot(
      io,
      { root: linked, projectRoot: root, config: {} },
      "linux",
    );
    expect(snapshot[".git/config.worktree"]).toBeDefined();
    expect(snapshot["common Git directory/config"]).toBeDefined();
    expect(calls.filter((call) => call.startsWith("rev-parse"))).toHaveLength(1);
  });

  it.skipIf(process.platform === "win32")(
    "preserves embedded newlines in Git directory names",
    () => {
      const nested = path.join(root, "line\nbreak");
      git("init", "-q", nested);
      const { io } = counted();
      const snapshot = protectedSnapshot(
        io,
        { root: nested, projectRoot: nested, config: {} },
        "linux",
      );
      expect(snapshot[".git/config"]).toBeDefined();
      expect(snapshot["common Git directory/config"]).toBeUndefined();
    },
  );

  it("rejects a truncated Git directory pair instead of skipping common metadata", () => {
    const { io } = counted();
    io.git = () => path.join(root, ".git") + "\n";
    expect(() => protectedSnapshot(io, { root, projectRoot: root, config: {} }, "linux")).toThrow(
      /invalid Git/i,
    );
  });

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

  it("#72-3b skips the work tree check for a root the runtime already resolved", () => {
    const { io, calls } = counted();
    const reads = pushReads(io, [root]);
    expect(pushTargets(reads, root, null, true)[0]?.dstBranch).toBe("main");
    expect(followedTags(reads, root, null, null)).toEqual([]);
    expect(calls).toEqual(["symbolic-ref --quiet HEAD", "config --includes --null --list"]);
  });

  it("122-P2-2 reads only the config for an unmapped explicit branch", () => {
    git("switch", "-qc", "topic");
    git("config", "branch.topic.remote", "origin");
    git("config", "branch.topic.merge", "refs/heads/main");
    const { io, calls } = counted();
    expect(mappedTargets(pushReads(io, [root]), root, "origin", "topic")).toEqual([]);
    expect(calls).toEqual(["config --includes --null --list"]);
    git("config", "push.default", "upstream");
    expect(mappedTargets(pushReads(io, [root]), root, null, "topic")).toEqual([
      { dstBranch: "main", isTag: false, isForce: false, isDelete: false },
    ]);
  });

  it("PR142 P1-4 resolves a push source without fetching from a promisor remote", () => {
    git("config", "uploadpack.allowFilter", "true");
    git("config", "uploadpack.allowAnySHA1InWant", "true");
    execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: root, input: "seed\n" });
    const blob = execFileSync("git", ["hash-object", "--stdin"], {
      cwd: root,
      input: "seed\n",
      encoding: "utf8",
    }).trim();
    const tree = execFileSync("git", ["mktree"], {
      cwd: root,
      input: `100644 blob ${blob}\tsample\n`,
      encoding: "utf8",
    }).trim();
    const commit = execFileSync("git", ["commit-tree", "-m", "seed", "-p", "HEAD", tree], {
      cwd: root,
      encoding: "utf8",
    }).trim();
    git("update-ref", "refs/heads/main", commit);
    const partial = `${root}-partial`;
    try {
      execFileSync("git", [
        "clone",
        "-q",
        "--no-checkout",
        "--filter=blob:none",
        `file://${root}`,
        partial,
      ]);
      execFileSync("git", ["config", "push.default", "upstream"], { cwd: partial });
      const present = (): boolean => {
        try {
          execFileSync("git", ["--no-lazy-fetch", "cat-file", "-t", blob], {
            cwd: partial,
            stdio: "pipe",
          });
          return true;
        } catch {
          return false;
        }
      };
      expect(present()).toBe(false);
      const reads = pushReads(new HookIO(30_000));
      expect(mappedTargets(reads, partial, "origin", `${blob}^{blob}`)).toEqual([]);
      expect(present()).toBe(false);
    } finally {
      rmSync(partial, { recursive: true, force: true });
    }
  });

  it("128-P3-2 reads remote.<name>.mirror with Git boolean semantics", () => {
    git("remote", "add", "origin", root);
    git("config", "remote.origin.mirror", "1k");
    expect(() => pushTargets(pushReads(new HookIO(30_000)), root, null, true)).toThrow(/mirror/);
    git("config", "remote.origin.mirror", "0k");
    expect(pushTargets(pushReads(new HookIO(30_000)), root, null, true)).toHaveLength(1);
  });

  it("128-P2-1 checks more than 384 remote tips in batches", () => {
    // 385 distinct remote branches that the local repository knows, in one fast-import.
    const stream = Array.from(
      { length: 385 },
      (_, i) =>
        `commit refs/heads/b${i}\ncommitter F <f@example.invalid> 0 +0000\ndata ${String(i).length}\n${i}\n`,
    ).join("");
    execFileSync("git", ["fast-import", "--quiet"], { cwd: root, input: stream });
    const remote = path.join(root, "..", path.basename(root) + "-origin.git");
    try {
      git("clone", "-q", "--bare", ".", remote);
      git("remote", "add", "origin", remote);
      git("config", "push.followTags", "true");
      const lonely = execFileSync("git", ["commit-tree", "-m", "lonely", "HEAD^{tree}"], {
        cwd: root,
        encoding: "utf8",
      }).trim();
      git("tag", "-am", "unreachable", "v99", lonely);
      const { io, calls } = counted();
      expect(followedTags(pushReads(io), root, "origin", ["main:refs/heads/topic"])).toEqual([]);
      expect(calls.filter((call) => call.includes("--merged"))).toHaveLength(2);
      // The remote keeps every branch, so a tag on any of them in either batch follows.
      for (const branch of ["b0", "b99", "main"]) {
        git("tag", "-f", "-am", "reachable", "v99", branch);
        expect(followedTags(pushReads(io), root, "origin", ["main:refs/heads/topic"])).toEqual([
          { dstBranch: "refs/tags/v99", isTag: true, isForce: false, isDelete: false },
        ]);
      }
    } finally {
      rmSync(remote, { recursive: true, force: true });
    }
  });

  it("reads the repository again for a new decision", () => {
    const { io, calls } = counted();
    expect(pushTargets(pushReads(io), root, null, true)[0]?.dstBranch).toBe("main");
    git("switch", "-qc", "feature");
    git("config", "push.followTags", "true");
    expect(pushTargets(pushReads(io), root, null, true)[0]?.dstBranch).toBe("feature");
    expect(followedTags(pushReads(io), root, null, null)).toEqual([]);
    expect(calls.filter((call) => call.startsWith("config --includes --null"))).toHaveLength(3);
    expect(calls.filter((call) => call.includes("--type=bool"))).toHaveLength(1);
  });
});

const oid = "a".repeat(40);
const tag = "refs/tags/v1";
const annotated = `tag\t${tag}\n`;
const advertised = `${oid}\t${tag}\n`;

function tagReads(overrides: Record<string, string | null>, calls: string[] = []) {
  const io = new HookIO(30_000);
  const output: Record<string, string | null> = {
    "--is-inside-work-tree": "true\n",
    "symbolic-ref": "refs/heads/feature\n",
    config: "push.followtags\ntrue\0core.fsmonitor\nfalse\0",
    "for-each-ref": annotated,
    "--type=bool": "true\n",
    "--is-shallow-repository": "false\n",
    "--verify": oid + "\n",
    "--merged": annotated,
    remote: "origin.git\n",
    "ls-remote": "",
    ...overrides,
  };
  io.git = (_cwd, args) => {
    calls.push(args.join(" "));
    const key = args.findLast((arg) => Object.hasOwn(output, arg));
    if (!key) throw new Error("Unexpected Git call");
    return output[key] ?? null;
  };
  // All Git output is supplied above. These cases need no repository setup.
  return followedTags(pushReads(io), "/repo", null, ["HEAD:refs/heads/new"]);
}

it.each([
  ["--is-inside-work-tree", "garbage\n"],
  ["symbolic-ref", "garbage\n"],
  ["symbolic-ref", "refs/heads/main\nrefs/heads/topic\n"],
  ["symbolic-ref", "refs/heads/bad..name\n"],
  ["config", ""],
  ["config", "garbage\n"],
  ["config", "core.fsmonitor\nfalse\0push.followtags\ntru"],
  ["config", "core.fsmonitor\nfalse\0garbage\0"],
  ["for-each-ref", "garbage\n"],
  ["for-each-ref", annotated + "commit\trefs/tags/v2"],
  ["for-each-ref", "tag\trefs/tags/v.lock\n"],
  ["--verify", ""],
  ["--verify", "HEAD\n"],
  ["--verify", oid + "\n\n"],
  ["--verify", "0".repeat(40) + "\n"],
  ["--merged", "garbage\n"],
  ["--merged", annotated + "\n"],
  ["--merged", "tag\trefs/tags/v1\textra\n"],
  ["remote", "origin.git\n\n"],
  ["ls-remote", `garbage\t${tag}\n`],
  ["ls-remote", advertised + `${oid}\trefs/tags/v2`],
  ["ls-remote", advertised + advertised],
  ["--type=bool", "yes\n"],
  ["ls-remote", advertised + `${oid}\trefs/tags/v2/../bad\n`],
])("H01 rejects malformed %s output %j", (key, value) => {
  expect(() => tagReads({ [key]: value })).toThrow(/invalid Git/i);
});

it("H01 accepts detached HEAD, empty tag lists and SHA-256, and treats an empty remote as missing the tag", () => {
  expect(tagReads({ "symbolic-ref": null, "for-each-ref": "" })).toEqual([]);
  expect(tagReads({ "--merged": "" })).toEqual([]);
  const sha256 = "b".repeat(64);
  expect(tagReads({ "--verify": sha256 + "\n", "ls-remote": `${sha256}\t${tag}\n` })).toEqual([]);
  expect(tagReads({ "ls-remote": "" })).toMatchObject([{ dstBranch: tag }]);
});

it.each(["", `${oid} commit\n`, `${oid} tag\n${oid}^{} missing\n`, "bad\nbad\n"])(
  "H02 rejects incomplete or malformed object reads %j",
  (output) => {
    expect(() =>
      tagReads({ "ls-remote": `${oid}\trefs/heads/topic\n`, "cat-file": output }),
    ).toThrow(/cat-file.*--no-follow-tags/);
  },
);

it("H02 rejects incomplete histories only for outstanding candidates", () => {
  const shallow = { "--is-shallow-repository": "true\n" };
  expect(() => tagReads(shallow)).toThrow(/shallow.*--no-follow-tags/);
  expect(tagReads({ ...shallow, "ls-remote": advertised })).toEqual([]);
  expect(() =>
    tagReads({
      config: "push.followtags\ntrue\0core.fsmonitor\nfalse\0remote.origin.promisor\ntrue\0",
    }),
  ).toThrow(/partial.*--no-follow-tags/);
});

it("128-P3-1 treats remote.<name>.promisor=false as a complete clone", () => {
  const config = "push.followtags\ntrue\0core.fsmonitor\nfalse\0remote.origin.promisor\n";
  expect(
    tagReads({ config: `${config}false\0`, "remote.origin.promisor": "false\n" }),
  ).toMatchObject([{ dstBranch: tag }]);
  expect(() => tagReads({ config: `${config}true\0`, "remote.origin.promisor": "true\n" })).toThrow(
    /partial.*--no-follow-tags/,
  );
});

it("128-P3-2 checks for a shallow repository once per decision", () => {
  const calls: string[] = [];
  expect(tagReads({ remote: "a.git\nb.git\n" }, calls)).toMatchObject([{ dstBranch: tag }]);
  expect(calls.filter((call) => call.includes("ls-remote"))).toHaveLength(2);
  expect(calls.filter((call) => call.includes("--is-shallow-repository"))).toHaveLength(1);
});

it("128-P2-1 reports a remote ref limit apart from malformed output", () => {
  const refs = Array.from(
    { length: 10001 },
    (_, i) => `${(i + 1).toString(16).padStart(40, "0")}\trefs/heads/b${i}\n`,
  ).join("");
  expect(() => tagReads({ "ls-remote": refs })).toThrow(
    /^Too many distinct remote objects to verify \(10001 > 10000\)\. Push the branch with --no-follow-tags$/,
  );
});
