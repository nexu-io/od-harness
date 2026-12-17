import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { evaluateShellCommand } from "../../src/hook/index.ts";
import { HookIO } from "../../src/hook/runtime/io.ts";
import { readMessage } from "../../src/hook/runtime/message.ts";
import { scanNewFiles } from "../../src/hook/runtime/new-files.ts";

function evaluate(io: HookIO, cwd: string, command: string) {
  return evaluateShellCommand(command, {
    agent: "codex",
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
    const io = new HookIO(4_000);
    vi.spyOn(io, "git").mockReturnValue(output);
    expect(evaluate(io, process.cwd(), "git commit -C HEAD")).toMatchObject({
      decision: "deny",
      reason: expect.stringContaining("Cannot inspect"),
    });
  });

  it("keeps empty messages and blobs distinct from unreadable objects", () => {
    const io = new HookIO(4_000);
    vi.spyOn(io, "git").mockReturnValueOnce(`${headers}\n\n`).mockReturnValueOnce("");
    expect(readMessage(io, ".", "commit", "HEAD")).toBe("");
    expect(readMessage(io, ".", "blob", "HEAD:note")).toBe("");
  });

  it("reads the whole message of a signed SHA-256 merge without a final newline", () => {
    const id = "b".repeat(64);
    const output = `tree ${id}\nparent ${id}\nparent ${id}\n${authors}\ngpgsig start\n \n end\n\ntitle\n\nbody`;
    const io = new HookIO(4_000);
    vi.spyOn(io, "git").mockReturnValue(output);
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

  function add(untracked: string, staged: string) {
    const io = new HookIO(4_000);
    vi.spyOn(io, "git")
      .mockReturnValueOnce(root)
      .mockReturnValueOnce(untracked)
      .mockReturnValueOnce(staged);
    return evaluate(io, root, "git add new.txt");
  }

  it.each([
    ["garbage\n", ""],
    ["", "new.txt"],
    ["new", ".txt\0"],
    ["\0", ""],
    ["new.txt\0\0", ""],
    ["", "../outside\0"],
  ])("denies malformed file lists (case %#)", (untracked, staged) => {
    expect(add(untracked, staged)).toMatchObject({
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
    expect(add(untracked, staged).decision).toBe("allow");
  });
});
