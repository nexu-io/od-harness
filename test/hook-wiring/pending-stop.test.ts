import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, chmodSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import {
  bash,
  decision,
  edit,
  git,
  hooks,
  invoke,
  root,
  receiptPath,
  sandbox,
  stop,
  write,
} from "./runtime-fixture.ts";

const stopCommand = [process.execPath, "-e", "console.error(process.cwd()); process.exit(1)"];
const baseline = "oxlint-suppressions.json";

it.each(["cc", "codex", "agy"] as const)("recovers a missing shell Post for %s", (agent) => {
  hooks({ stopCommand });
  expect(decision(invoke(agent, "pre-bash", bash(agent, "node script.mjs")))).toBe("allow");
  write("sample.txt", "changed");
  expect(decision(invoke(agent, "stop", stop(agent)))).toBe(agent === "agy" ? "continue" : "block");
  expect(decision(invoke(agent, "stop", stop(agent, true)))).toBe("allow");
});

it.each(["cc", "codex", "agy"] as const)(
  "checks only the unresolved edit targets for %s",
  (agent) => {
    hooks({ stopCommand });
    expect(decision(invoke(agent, "pre-edit", edit(agent)))).toBe("allow");
    write("unrelated.txt", "changed");
    expect(decision(invoke(agent, "stop", stop(agent)))).toBe("allow");
    invoke(agent, "pre-edit", edit(agent));
    write("src/example.ts", "changed");
    expect(decision(invoke(agent, "stop", stop(agent)))).toBe(
      agent === "agy" ? "continue" : "block",
    );
  },
);

it.each(["edit", "shell", "oversized"])("keeps a snapshot after an incomplete %s Post", (kind) => {
  hooks({ stopCommand });
  const payload = kind === "edit" ? edit("cc") : bash("cc", "ls");
  invoke("cc", kind === "edit" ? "pre-edit" : "pre-bash", payload);
  write("src/example.ts", "changed");
  const post = invoke(
    "cc",
    "post-tool",
    kind === "oversized"
      ? { ...payload, result: "x".repeat(1048576) }
      : { ...payload, tool_input: {} },
  );
  expect.soft(JSON.stringify(post.output) + post.stderr).toMatch(/NOT VERIFIED|exceeded/);
  expect(decision(invoke("cc", "stop", stop("cc")))).toBe("block");
});

it("does not infer changes from a dirty tree or carry a no-op into another round", () => {
  hooks({ stopCommand });
  write("sample.txt", "old");
  invoke("cc", "pre-bash", bash("cc", "ls"));
  expect(invoke("cc", "stop", { ...stop("cc"), prompt_id: "first" }).output).toEqual({});
  write("sample.txt", "new");
  expect(invoke("cc", "stop", { ...stop("cc"), prompt_id: "second" }).output).toEqual({});
});

it("keeps overlapping snapshots without an ID despite repeated Post events", () => {
  hooks({ stopCommand });
  const payload = { ...bash("cc", "ls"), tool_use_id: undefined };
  invoke("cc", "pre-bash", payload);
  write(baseline, "{}");
  invoke("cc", "pre-bash", payload);
  invoke("cc", "post-tool", payload);
  invoke("cc", "post-tool", payload);
  expect(invoke("cc", "stop", stop("cc")).output["reason"]).toContain(baseline);
});

it("does not let a late Post for another ID consume a newer call", () => {
  const first = bash("cc", "ls");
  invoke("cc", "pre-bash", first);
  invoke("cc", "pre-bash", bash("cc", "ls", root, "second"));
  invoke("cc", "post-tool", first);
  invoke("cc", "post-tool", first);
  write(baseline, "{}");
  expect(invoke("cc", "stop", stop("cc")).output["reason"]).toContain(baseline);
});

it("protects a baseline without a completed refresh even without a Stop command", () => {
  write(baseline, '{"src/example.ts":{"no-console":{"count":2}}}');
  invoke("cc", "pre-bash", bash("cc", "od-harness baseline refresh"));
  write(baseline, "{}");
  expect(invoke("cc", "stop", { ...stop("cc"), session_id: "other" }).output).toEqual({});
  expect(invoke("cc", "stop", stop("cc")).output["reason"]).toContain(baseline);
  expect(decision(invoke("cc", "stop", stop("cc", true)))).toBe("allow");
});

it("warns in advisory mode without spending a block", () => {
  hooks({ mode: "advisory", stopCommand });
  invoke("cc", "pre-bash", bash("cc", "ls"));
  write("sample.txt", "new");
  const result = invoke("cc", "stop", stop("cc"));
  expect(decision(result)).toBe("allow");
  expect(result.output["systemMessage"]).toContain("Stop check failed");
});

it("checks a verified linked worktree after returning to the launch directory", () => {
  hooks({ stopCommand });
  git("add", ".harness/config.json");
  git("commit", "-qm", "policy");
  const linked = path.join(sandbox, "linked");
  git("worktree", "add", "-qb", "linked", linked);
  invoke("cc", "pre-bash", bash("cc", "ls", linked));
  writeFileSync(path.join(linked, "sample.txt"), "changed");
  expect(invoke("cc", "stop", stop("cc")).output["reason"]).toContain("linked");
});

it.skipIf(process.platform === "win32").each(["post-tool", "stop"] as const)(
  "retains protection after a failed %s status query",
  (event) => {
    const payload = bash("cc", "ls");
    invoke("cc", "pre-bash", payload);
    write(baseline, "{}");
    const gitPath = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    const shim = "node_modules/.bin/git";
    write(
      shim,
      `#!/bin/sh
case "$*" in *"status --porcelain"*) exit 128 ;; esac
exec "${gitPath}" "$@"
`,
    );
    chmodSync(path.join(root, shim), 0o755);
    expect
      .soft(invoke("cc", event, event === "stop" ? stop("cc") : payload).output["systemMessage"])
      .toContain("NOT VERIFIED");
    rmSync(path.join(root, shim));
    expect(invoke("cc", "stop", stop("cc")).output["reason"]).toContain(baseline);
  },
);

it.each(["expired", "overflow"])("warns and keeps configured checks for %s snapshots", (kind) => {
  hooks({ stopCommand });
  invoke("cc", "pre-bash", bash("cc", "ls"));
  const dir = path.dirname(receiptPath());
  const state = path.join(
    dir,
    readdirSync(dir).find((name) => name.startsWith("cc-") && name.endsWith(".json"))!,
  );
  const data = JSON.parse(readFileSync(state, "utf8"));
  const call = Object.values(data.pending)[0] as { created: number }[];
  if (kind === "expired") call[0]!.created = 1;
  else for (let i = 0; i < 64; i++) data.pending["extra-" + i] = call;
  writeFileSync(state, JSON.stringify(data));
  write("sample.txt", "change");
  const result = invoke("cc", "stop", stop("cc"));
  expect(decision(result)).toBe("block");
  expect(result.output["reason"]).toContain("Stop check failed");
  expect(result.output["reason"]).toContain("NOT VERIFIED");
  expect(readdirSync(dir).some((name) => name.endsWith(".unverified"))).toBe(true);
  expect(Object.keys(JSON.parse(readFileSync(state, "utf8")).pending)).toHaveLength(0);
});

it("uses an older shell snapshot without project or sequence metadata", () => {
  invoke("cc", "pre-bash", bash("cc", "ls"));
  const dir = path.dirname(receiptPath());
  const state = path.join(
    dir,
    readdirSync(dir).find((name) => name.startsWith("cc-") && name.endsWith(".json"))!,
  );
  const data = JSON.parse(readFileSync(state, "utf8"));
  const call = Object.values(data.pending)[0] as Record<string, unknown>[];
  delete call[0]!["projectRoot"];
  delete call[0]!["created"];
  delete data.sequence;
  data.pending = { legacy: call };
  writeFileSync(state, JSON.stringify(data));
  write(baseline, "{}");
  expect(invoke("cc", "stop", stop("cc")).output["reason"]).toContain(baseline);
});

it("retains the original protected stamp when the second call finishes first", () => {
  const first = bash("cc", "ls");
  const second = bash("cc", "ls", root, "second");
  write(baseline, "{}");
  invoke("cc", "pre-bash", first);
  write(baseline, "{ }");
  invoke("cc", "pre-bash", second);
  write(baseline, "{  }");
  invoke("cc", "post-tool", second);
  expect(invoke("cc", "stop", stop("cc")).output["reason"]).toContain(baseline);
  write(baseline, "{}");
  expect(invoke("cc", "stop", stop("cc", true)).output).toEqual({});
});

it("does not reconcile a remote edit against a local change", () => {
  hooks({ stopCommand });
  const payload = { ...edit("codex"), tool_target_is_remote: true };
  expect(decision(invoke("codex", "pre-edit", payload))).toBe("allow");
  write("src/example.ts", "local change");
  expect(invoke("codex", "stop", stop("codex")).output).toEqual({});
});
