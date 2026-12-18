import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { evaluateShellCommand } from "../../src/hook/index.ts";
import { HookIO } from "../../src/hook/runtime/io.ts";
import { readMessage } from "../../src/hook/runtime/message.ts";
import { scanNewFiles } from "../../src/hook/runtime/new-files.ts";
import type { AgentKind } from "../../src/hook/types.ts";

const agents: readonly AgentKind[] = ["cc", "codex", "agy"];

// Frame an object the way `git cat-file --batch` prints it.
function batch(content: string, type = "commit", size = Buffer.byteLength(content)): string {
  return `${"c".repeat(40)} ${type} ${size}\n${content}\n`;
}

function evaluate(io: HookIO, cwd: string, command: string, agent: AgentKind = "codex") {
  return evaluateShellCommand(command, {
    agent,
    repoRoot: cwd,
    cwd,
    readMessage: (...args) => readMessage(io, ...args),
    scanNewFiles: (...args) => scanNewFiles(io, ...args),
  }).verdict;
}

describe("successful git cat-file output", () => {
  const tree = "tree " + "a".repeat(40);
  const identity = "Name <person@example.org> 1700000000 +0000";
  const authors = `author ${identity}\ncommitter ${identity}`;
  const headers = `${tree}\n${authors}`;

  it.each([
    "",
    "garbage\n",
    "garbage\n\nmessage",
    headers,
    `${tree}\n\nmessage`,
    `tree bad\n${authors}\n\nmessage`,
    `${tree}\nparent bad\n${authors}\n\nmessage`,
    `${tree}\nauthor ${identity}\ncommitter broken\n\nmessage`,
    `${headers}\ncommitter ${identity}\n\nmessage`,
    `${headers}\nmalformed\n\nmessage`,
    `${headers}\n\nmessage\0`,
  ])("denies reuse of a malformed commit (case %#)", (output) => {
    for (const agent of agents) {
      const io = new HookIO(4_000);
      vi.spyOn(io, "git").mockReturnValue(batch(output));
      expect(evaluate(io, process.cwd(), "git commit -C HEAD", agent)).toMatchObject({
        decision: "deny",
        reason: expect.stringContaining("Cannot inspect"),
      });
    }
  });

  const message = `${headers}\n\ntitle\n\nCo-Authored-By: Bot <bot@example.org>`;
  const short = `${headers}\n\ntitle`;
  it.each([
    ["", ""],
    ["a body cut short", batch(short, "commit", Buffer.byteLength(message))],
    ["a body longer than declared", batch(message, "commit", Buffer.byteLength(short))],
    ["no final newline", batch(short).slice(0, -1)],
    ["a missing object", "HEAD^{commit} missing\n"],
    ["another object type", batch(short, "tag")],
    ["a bad object id", batch(short).replace("c".repeat(40), "c".repeat(39))],
    ["no header", short],
  ])("denies cat-file --batch output with %s", (_name, output) => {
    for (const agent of agents) {
      const io = new HookIO(4_000);
      vi.spyOn(io, "git").mockReturnValue(output);
      expect(evaluate(io, process.cwd(), "git commit -C HEAD", agent)).toMatchObject({
        decision: "deny",
        reason: expect.stringContaining("Cannot inspect"),
      });
    }
  });

  it("denies a commit body cut short whatever query form is used", () => {
    // Raw `cat-file commit` output looks the same as a legitimate short body.
    for (const agent of agents) {
      const io = new HookIO(4_000);
      vi.spyOn(io, "git").mockImplementation((_cwd, args) =>
        args.includes("--batch") ? batch(short, "commit", Buffer.byteLength(message)) : short,
      );
      expect(evaluate(io, process.cwd(), "git commit -C HEAD", agent)).toMatchObject({
        decision: "deny",
        reason: expect.stringContaining("Cannot inspect"),
      });
    }
  });

  it("reads real commits, annotated tags and note blobs through Git", () => {
    const repo = mkdtempSync(path.join(tmpdir(), "od-hook-cat-file-"));
    try {
      const run = (...args: string[]) =>
        execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
      run("init", "-q");
      run("config", "user.email", "fixture@example.invalid");
      run("config", "user.name", "fixture");
      run("config", "commit.gpgsign", "false");
      run("config", "tag.gpgsign", "false");
      run("commit", "-q", "--allow-empty", "-m", "title\n\nrésumé body");
      run("tag", "-a", "v1", "-m", "tag message");
      run("notes", "add", "-m", "note text", "HEAD");
      const io = new HookIO(4_000);
      expect(readMessage(io, repo, "commit", "v1")).toBe("title\n\nrésumé body\n");
      expect(
        readMessage(io, repo, "blob", "refs/notes/commits:" + run("rev-parse", "HEAD").trim()),
      ).toBe("note text\n");
      expect(readMessage(io, repo, "commit", ":/title")).toBe("title\n\nrésumé body\n");
      expect(readMessage(io, repo, "commit", "missing")).toBeNull();
      expect(readMessage(io, repo, "blob", "HEAD")).toBeNull();
    } finally {
      rmSync(repo, { force: true, recursive: true });
    }
  }, 30_000);

  it("asks Git for the peeled object of the requested kind on stdin", () => {
    const io = new HookIO(4_000);
    const git = vi.spyOn(io, "git").mockReturnValue(batch(short));
    expect(readMessage(io, ".", "commit", "v1.0")).toBe("title");
    expect(git).toHaveBeenCalledWith(".", ["cat-file", "--batch"], [], {
      env: { GIT_NO_LAZY_FETCH: "1" },
      input: "v1.0^{commit}\n",
    });
    expect(readMessage(io, ".", "commit", "HEAD\nHEAD~1")).toBeNull();
  });

  it("keeps empty messages and blobs distinct from unreadable objects", () => {
    const io = new HookIO(4_000);
    vi.spyOn(io, "git")
      .mockReturnValueOnce(batch(`${headers}\n\n`))
      .mockReturnValueOnce(batch("", "blob"));
    expect(readMessage(io, ".", "commit", "HEAD")).toBe("");
    expect(readMessage(io, ".", "blob", "HEAD:note")).toBe("");
  });

  it("reads a multibyte message whose declared size counts bytes", () => {
    const io = new HookIO(4_000);
    vi.spyOn(io, "git").mockReturnValue(batch(`${headers}\n\nrésumé ✓`));
    expect(readMessage(io, ".", "commit", "HEAD")).toBe("résumé ✓");
  });

  it("reads the whole message of a signed SHA-256 merge without a final newline", () => {
    const id = "b".repeat(64);
    const output = `tree ${id}\nparent ${id}\nparent ${id}\n${authors}\ngpgsig start\n \n end\n\ntitle\n\nbody`;
    const io = new HookIO(4_000);
    vi.spyOn(io, "git").mockReturnValue(batch(output));
    expect(readMessage(io, ".", "commit", "HEAD")).toBe("title\n\nbody");
  });
});

describe("successful git add path queries", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "od-hook-new-files-"));
    writeFileSync(path.join(root, "new.txt"), "safe");
  });

  afterEach(() => rmSync(root, { force: true, recursive: true }));

  function add(untracked: string, staged: string, top = `${root}\n`, agent: AgentKind = "codex") {
    const io = new HookIO(4_000);
    vi.spyOn(io, "git")
      .mockReturnValueOnce(top)
      .mockReturnValueOnce(untracked)
      .mockReturnValueOnce(staged);
    return evaluate(io, root, "git add new.txt", agent);
  }

  it.each(agents)("denies a truncated or unusable top-level directory (%s)", (agent) => {
    writeFileSync(path.join(root, "new.txt"), "AKIAIOSFODNN7EXAMPLE");
    writeFileSync(path.join(root, "file"), "");
    mkdirSync(path.join(root, "dir"));
    for (const top of [root, `${root.slice(0, -3)}\n`, `${root}\n\n`, "\n", `${root}/file\n`]) {
      expect(add("new.txt\0", "", top, agent)).toMatchObject({
        decision: "deny",
        reason: expect.stringContaining("Cannot inspect"),
      });
    }
    writeFileSync(path.join(root, "new.txt"), "safe");
    expect(add("new.txt\0", "dir\0", `${root}\n`, agent).decision).toBe("allow");
  });

  it.each(agents)("denies untracked paths that no longer exist (%s)", (agent) => {
    for (const staged of ["", "gone.txt\0"])
      expect(add("gone.txt\0", staged, `${root}\n`, agent)).toMatchObject({
        decision: "deny",
        reason: expect.stringContaining("Cannot inspect"),
      });
    // git add drops a staged new file that was deleted from the work tree.
    expect(add("", "gone.txt\0", `${root}\n`, agent).decision).toBe("allow");
  });

  it.each([
    ["garbage\n", ""],
    ["", "new.txt"],
    ["new", ".txt\0"],
    ["\0", ""],
    ["new.txt\0\0", ""],
    ["", "../outside\0"],
  ])("denies malformed file lists (case %#)", (untracked, staged) => {
    for (const agent of agents)
      expect(add(untracked, staged, `${root}\n`, agent)).toMatchObject({
        decision: "deny",
        reason: expect.stringContaining("Cannot inspect"),
      });
  });

  it.each([
    ["", ""],
    ["new.txt\0", ""],
    ["", "new.txt\0"],
    ["new.txt\0", "new.txt\0"],
  ])("accepts complete file lists (case %#)", (untracked, staged) => {
    for (const agent of agents)
      expect(add(untracked, staged, `${root}\n`, agent).decision).toBe("allow");
  });
});
