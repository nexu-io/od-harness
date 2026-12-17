import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { normalizeHookPayload } from "../../src/hook/adapters/normalize.ts";
import { HookIO } from "../../src/hook/runtime/io.ts";
import { afterTool, beforeTool } from "../../src/hook/runtime/session.ts";
import { ALL_AGENTS, type AgentKind } from "../../src/hook/types.ts";
import {
  bash,
  cliEntry,
  decision,
  edit,
  git,
  hooks,
  invoke,
  receiptPath,
  root,
  stop,
  tmp,
  write,
} from "./runtime-fixture.ts";

const baseline = "oxlint-suppressions.json";
const debt = '{"src/example.ts":{"no-console":{"count":2}}}';
const reduced = debt.replace("2", "1");
const refresh = "od-harness baseline refresh";
const prune = "oxlint --prune-suppressions";
const read = "git status --short";
const silent = { status: 0, stderr: "", output: {} };

function withoutId(agent: AgentKind, command?: string) {
  const payload = command ? bash(agent, command) : edit(agent);
  delete payload["tool_use_id"];
  if (agent === "agy") delete (payload["toolCall"] as Record<string, unknown>)["id"];
  return payload;
}

describe.each(ALL_AGENTS)("%s without a tool call ID", (agent) => {
  it.each([refresh, prune])("rechecks the exact result of %s", (command) => {
    write(baseline, debt);
    const payload = withoutId(agent, command);
    expect(decision(invoke(agent, "pre-bash", payload))).toBe("allow");
    write(baseline, reduced);
    expect(invoke(agent, "post-tool", { ...payload, result: "done" })).toEqual(silent);
    expect(invoke(agent, "stop", stop(agent))).toEqual(silent);
  });
});

it.each([refresh, prune])("rejects a second shrink after %s", (command) => {
  write(baseline, debt);
  const payload = withoutId("cc", command);
  invoke("cc", "pre-bash", payload);
  write(baseline, reduced);
  invoke("cc", "post-tool", payload);
  write(baseline, "{}");
  invoke("cc", "post-tool", payload);
  expect(invoke("cc", "stop", stop("cc")).output["reason"]).toContain(baseline);
});

it.each([refresh, prune])("does not authorize %s without a Post", (command) => {
  write(baseline, debt);
  invoke("cc", "pre-bash", withoutId("cc", command));
  write(baseline, reduced);
  expect(invoke("cc", "stop", stop("cc")).output["reason"]).toContain(baseline);
});

it("retains protection for an unresolved reader overlapping maintenance", () => {
  write(baseline, debt);
  invoke("cc", "pre-bash", bash("cc", read));
  const payload = withoutId("cc", refresh);
  invoke("cc", "pre-bash", payload);
  write(baseline, reduced);
  invoke("cc", "post-tool", payload);
  expect(invoke("cc", "stop", stop("cc")).output["reason"]).toContain(baseline);
});

it("keeps other files protected without a false advisory for the baseline", () => {
  hooks({ mode: "advisory" });
  write(baseline, debt);
  const payload = withoutId("cc", refresh);
  invoke("cc", "pre-bash", payload);
  write(baseline, reduced);
  invoke("cc", "post-tool", payload);
  write(".codex/hooks.json", "{}");
  const notice = invoke("cc", "stop", stop("cc")).output["systemMessage"];
  expect(notice).toContain(".codex/hooks.json");
  expect(notice).not.toContain(baseline);
});

it.each([false, true])(
  "keeps paired ID-less reads bounded (alternating edits: %s)",
  async (alternate) => {
    const payload = withoutId("cc", read);
    const repo = { root, projectRoot: root, config: {} };
    const pre = normalizeHookPayload("cc", "pre-bash", payload);
    const post = normalizeHookPayload("cc", "post-tool", payload);
    vi.stubEnv("TMPDIR", tmp);
    vi.stubEnv("TEMP", tmp);
    vi.stubEnv("TMP", tmp);
    try {
      const target = { ...edit("cc", "sample.txt"), tool_use_id: undefined };
      for (let i = 0; i < (alternate ? 33 : 65); i++) {
        await beforeTool(new HookIO(5000), pre, [repo], "linux");
        expect(await afterTool(new HookIO(5000), post, [repo], repo, "linux", undefined)).toEqual({
          decision: "allow",
        });
        if (alternate) {
          await beforeTool(
            new HookIO(5000),
            normalizeHookPayload("cc", "pre-edit", target),
            [repo],
            "linux",
          );
          write("sample.txt", String(i));
          expect(
            await afterTool(
              new HookIO(5000),
              normalizeHookPayload("cc", "post-tool", target),
              [repo],
              repo,
              "linux",
              undefined,
            ),
          ).toEqual({ decision: "allow" });
        }
      }
      expect(invoke("cc", "stop", stop("cc"))).toEqual(silent);
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

it("still checks a late write after consecutive reads and a repeated Post", () => {
  const payload = withoutId("cc", read);
  for (let i = 0; i < 2; i++) {
    invoke("cc", "pre-bash", payload);
    invoke("cc", "post-tool", payload);
  }
  write(baseline, "{}");
  expect(invoke("cc", "stop", stop("cc")).output["reason"]).toContain(baseline);
});

it.each([refresh, prune])("does not authorize an ambiguous Post for %s", (command) => {
  const payload = withoutId("cc", command);
  write(baseline, debt);
  invoke("cc", "pre-bash", payload);
  invoke("cc", "pre-bash", payload);
  write(baseline, reduced);
  invoke("cc", "post-tool", payload);
  expect(invoke("cc", "stop", stop("cc")).output["reason"]).toContain(baseline);
});

it.each([refresh, prune])("does not accept a changed digest at Stop after %s", (command) => {
  const payload = withoutId("cc", command);
  write(baseline, debt);
  invoke("cc", "pre-bash", payload);
  write(baseline, reduced);
  invoke("cc", "post-tool", payload);
  write(baseline, reduced + "\n");
  expect(invoke("cc", "stop", stop("cc")).output["reason"]).toContain(baseline);
});

it.each(["failed", "growth"])("keeps an ID-less prune protected on %s", (kind) => {
  const payload = withoutId("agy", prune);
  write(baseline, debt);
  invoke("agy", "pre-bash", payload);
  write(baseline, kind === "failed" ? reduced : debt.replace("2", "3"));
  invoke("agy", "post-tool", { ...payload, error: kind === "failed" ? "failed" : "" });
  expect(invoke("agy", "stop", stop("agy")).output["reason"]).toContain(baseline);
});

// Before sequence keys, v1 stored the hash of the ID (or the shell command)
// without project, creation time or sequence metadata.
function legacyPre(key: string) {
  const dir = path.dirname(receiptPath());
  const file = path.join(
    dir,
    readdirSync(dir).find((name) => name.startsWith("cc-") && name.endsWith(".json"))!,
  );
  const state = JSON.parse(readFileSync(file, "utf8"));
  const snapshots = Object.values(state.pending)[0] as Record<string, unknown>[];
  for (const snapshot of snapshots) {
    delete snapshot["projectRoot"];
    delete snapshot["created"];
  }
  delete state.sequence;
  state.pending = { [createHash("sha256").update(key).digest("hex")]: snapshots };
  writeFileSync(file, JSON.stringify(state));
}

it.each([true, false])("matches a pre-upgrade shell snapshot (has ID: %s)", (id) => {
  const payload = id ? bash("cc", read) : withoutId("cc", read);
  invoke("cc", "pre-bash", payload);
  legacyPre(id ? "call-1" : read);
  expect(invoke("cc", "post-tool", payload)).toEqual(silent);
  expect(invoke("cc", "stop", stop("cc"))).toEqual(silent);
});

it("reports protected changes across upgrades even if the Post claims maintenance", () => {
  write(baseline, debt);
  invoke("cc", "pre-bash", bash("cc", read));
  legacyPre("call-1");
  write(baseline, "{}");
  expect(invoke("cc", "post-tool", bash("cc", prune)).output["systemMessage"]).toContain(baseline);
  expect(invoke("cc", "stop", stop("cc")).output["reason"]).toContain(baseline);
});

function paired(agent: AgentKind, command: string | undefined, run: () => void) {
  const payload = withoutId(agent, command);
  expect(decision(invoke(agent, command ? "pre-bash" : "pre-edit", payload))).toBe("allow");
  run();
  const result = invoke(agent, "post-tool", { ...payload, result: "done" });
  if (command) expect(result).toEqual(silent);
  else expect(JSON.stringify(result)).not.toContain("NOT VERIFIED");
}

describe.each(ALL_AGENTS)("%s ID-less maintenance workflows", (agent) => {
  it.each([refresh, prune])("accepts %s after earlier reads, edits or commits", (command) => {
    write("src/example.ts", "console.log(1);\nconsole.log(2);\n");
    write(baseline, debt);
    git("add", ".");
    git("commit", "-qm", "initial debt");
    if (command === prune) paired(agent, read, () => git("status", "--short"));
    paired(agent, undefined, () => write("src/example.ts", "console.log(1);\n"));
    if (command === refresh)
      paired(agent, "git commit -am edit", () => git("commit", "-am", "edit"));
    paired(agent, command, () => {
      const args =
        command === refresh
          ? [fileURLToPath(cliEntry), "baseline", "refresh"]
          : [path.join(root, "node_modules/oxlint/bin/oxlint"), "--prune-suppressions"];
      execFileSync(process.execPath, args, { cwd: root });
      expect(JSON.parse(readFileSync(path.join(root, baseline), "utf8"))).toEqual(
        JSON.parse(reduced),
      );
    });
    expect(invoke(agent, "stop", stop(agent))).toEqual(silent);
  });

  it.each([
    [refresh, refresh],
    [refresh, prune],
    [prune, prune],
  ])("accepts %s followed by %s", (first, second) => {
    write(baseline, debt);
    paired(agent, first, () => write(baseline, reduced));
    paired(agent, second, () => write(baseline, "{}"));
    expect(invoke(agent, "stop", stop(agent))).toEqual(silent);
  });
});

it.each(["legacy", "idless"])("accepts an identified refresh after a completed %s read", (kind) => {
  write(baseline, debt);
  const reader = kind === "legacy" ? bash("cc", read) : withoutId("cc", read);
  invoke("cc", "pre-bash", reader);
  if (kind === "legacy") legacyPre("call-1");
  expect(invoke("cc", "post-tool", reader)).toEqual(silent);
  const payload = bash("cc", refresh, root, "maintenance");
  invoke("cc", "pre-bash", payload);
  write(baseline, reduced);
  expect(invoke("cc", "post-tool", payload)).toEqual(silent);
  expect(invoke("cc", "stop", stop("cc"))).toEqual(silent);
});

it("does not lose the earliest stamp across an intervening write", () => {
  write(baseline, debt);
  paired("cc", read, () => git("status", "--short"));
  write(baseline, debt.replace("2", "3"));
  const payload = withoutId("cc", refresh);
  invoke("cc", "pre-bash", payload);
  write(baseline, reduced);
  invoke("cc", "post-tool", payload);
  expect(invoke("cc", "stop", stop("cc")).output["reason"]).toContain(baseline);
});

it("keeps an unresolved reader between a completed call and a verified shrink", () => {
  write(baseline, debt);
  paired("cc", refresh, () => write(baseline, reduced));
  invoke("cc", "pre-bash", bash("cc", read));
  const payload = withoutId("cc", refresh);
  invoke("cc", "pre-bash", payload);
  write(baseline, "{}");
  invoke("cc", "post-tool", payload);
  expect(invoke("cc", "stop", stop("cc")).output["reason"]).toContain(baseline);
});

it("keeps the first verified stamp if the second maintenance Post is missing", () => {
  write(baseline, debt);
  paired("cc", prune, () => write(baseline, reduced));
  invoke("cc", "pre-bash", withoutId("cc", prune));
  write(baseline, "{}");
  expect(invoke("cc", "stop", stop("cc")).output["reason"]).toContain(baseline);
});

it("does not retire a snapshot when the same edit path resolves outside the worktree", () => {
  hooks({ stopCommand: [process.execPath, "-e", "process.exit(1)"] });
  const payload = withoutId("cc");
  invoke("cc", "pre-edit", payload);
  write("src/example.ts", "changed");
  invoke("cc", "post-tool", { ...payload, cwd: path.dirname(root) });
  expect(decision(invoke("cc", "stop", stop("cc")))).toBe("block");
});
