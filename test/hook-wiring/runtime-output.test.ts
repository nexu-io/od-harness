import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, rmSync } from "node:fs";
import path from "node:path";
import { expect, expectTypeOf, it } from "vitest";
import type { SessionState } from "../../src/hook/runtime/state.ts";
import {
  bash,
  dirtyForStop,
  invocation,
  invoke,
  pkg,
  root,
  sandbox,
  stop,
  write,
} from "./runtime-fixture.ts";

const failure = "od-harness could not write the PreToolUse decision. Tool call blocked.\n";

function inject(source: string) {
  const entry = new URL("../../src/hook/runtime/index.ts", import.meta.url);
  write(
    "node_modules/@opendesignai/harness/hook.mjs",
    `export { runHook } from ${JSON.stringify(entry.href)};
    const error = new Error("EPIPE: private data");
    ${source}`,
  );
}

it.each([
  'process.stdout.write = () => { process.nextTick(() => process.stdout.emit("error", error)); return false }',
  'process.stdout.write = (_, cb) => { cb(error); setImmediate(() => process.stdout.emit("error", error)); }',
  "process.stdout.write = (_, cb) => cb(error)",
  "process.stdout.write = () => { throw error }",
])("H12 fails closed once for %s", (source) => {
  inject(source);
  expect(invoke("cc", "pre-bash", bash("cc", "git push origin main"))).toEqual({
    status: 2,
    stderr: failure,
    output: {},
  });
});

it("H12 keeps exit 2 when both streams fail and leaves empty allows and Stop nonblocking", () => {
  inject("process.stdout.write = process.stderr.write = (_, cb) => cb(error)");
  expect(invoke("codex", "pre-edit", "bad json")).toEqual({ status: 2, stderr: "", output: {} });
  expect(invoke("codex", "pre-bash", bash("codex", "pwd"))).toEqual({
    status: 0,
    stderr: "",
    output: {},
  });
  expect(invoke("codex", "stop", "bad json").status).toBe(0);
});

it("H12 lets the agy supervisor deny after a worker write failure", () => {
  inject("process.stdout.write = (_, cb) => cb(error)");
  expect(invoke("agy", "pre-bash", bash("agy", "git push origin main"))).toMatchObject({
    status: 0,
    stderr: failure,
    output: { decision: "deny" },
  });
});

it.runIf(existsSync("/dev/full")).each(["cc", "codex"] as const)(
  "H12 exits 2 on %s ENOSPC",
  (agent) => {
    const { executable, args, options } = invocation(agent, "pre-bash");
    const fd = openSync("/dev/full", "w");
    try {
      const result = spawnSync(executable, args, {
        ...options,
        input: JSON.stringify(bash(agent, "git push origin main")),
        stdio: ["pipe", fd, "pipe"],
        encoding: "utf8",
        timeout: 12000,
      });
      expect(result.status).toBe(2);
      expect(result.stderr).toBe(failure);
    } finally {
      closeSync(fd);
    }
  },
);

it.each(["cc", "codex", "agy"] as const)(
  "H17 warns on %s missing session without blocking",
  (agent) => {
    for (const id of ["", undefined]) {
      const result = invoke(agent, "stop", { ...stop(agent), session_id: id, conversationId: id });
      expect(result.status).toBe(0);
      expect(agent === "agy" ? result.stderr : result.output["systemMessage"]).toMatch(
        /NOT VERIFIED.*session ID/,
      );
      expect(result.output["decision"]).toBeUndefined();
    }
    expect(invoke(agent, "stop", stop(agent))).toEqual({ status: 0, output: {}, stderr: "" });
  },
);

it("H17 keeps worktree warnings alongside a missing Stop session", () => {
  write(".harness/config.json", "{");
  const result = invoke("cc", "stop", { cwd: root });
  expect(result.output["systemMessage"]).toContain("session ID");
  expect(result.output["systemMessage"]).toContain(".harness/config.json");
});

it.each([
  { fullyIdle: undefined },
  { fullyIdle: "true" },
  { terminationReason: "UNKNOWN" },
  { terminationReason: undefined },
  { terminationReason: 42 },
])("H17 warns once for malformed agy Stop %o", (fields) => {
  expectTypeOf<SessionState["warnedAgyStop"]>().toEqualTypeOf<boolean | undefined>();
  const payload = { ...stop("agy"), ...fields };
  expect(invoke("agy", "stop", payload)).toEqual({
    status: 0,
    output: {},
    stderr: expect.stringMatching(/^NOT VERIFIED:.*fullyIdle.*terminationReason.*\n$/),
  });
  expect(invoke("agy", "stop", payload).stderr).toBe("");
});

it("H17 keeps both Stop blocks after a malformed agy event", () => {
  dirtyForStop("process.exit(2)", "agy");
  expect(invoke("agy", "stop", { ...stop("agy"), fullyIdle: undefined }).stderr).toContain(
    "NOT VERIFIED",
  );
  for (const active of [false, true])
    expect(invoke("agy", "stop", stop("agy", active)).output["decision"]).toBe("continue");
});

it("H17 silently skips busy agy events and known non-target endings even without a session", () => {
  for (const fields of [
    { fullyIdle: false },
    { terminationReason: "USER_CANCELED" },
    { terminationReason: "MAX_INVOCATIONS" },
  ]) {
    expect(invoke("agy", "stop", { ...stop("agy"), conversationId: undefined, ...fields })).toEqual(
      { status: 0, output: {}, stderr: "" },
    );
  }
});

it("H18 resolves agy from the project or reports inactive in scratch and uninstalled clones", () => {
  const scratch = path.join(sandbox, "scratch");
  mkdirSync(scratch);
  const payload = bash("agy", "git push origin main", root);
  const inactive = {
    status: 0,
    output: { decision: "allow", reason: expect.stringContaining("Hooks are inactive") },
  };
  expect(invoke("agy", "pre-bash", payload, scratch)).toMatchObject(inactive);
  expect(invoke("agy", "pre-bash", payload).output["decision"]).toBe("deny");
  rmSync(pkg, { recursive: true });
  expect(invoke("agy", "pre-bash", payload)).toMatchObject(inactive);
});
