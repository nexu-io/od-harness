import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { formatSuppressions } from "../../src/cli/suppressions.ts";
import { sameRoot } from "../../src/hook/runtime/managed-baseline.ts";
import { hasUnverifiedStop } from "../../src/hook/runtime/state.ts";
import { ALL_AGENTS, type AgentKind } from "../../src/hook/types.ts";
import {
  bash,
  css,
  decision,
  edit,
  git,
  hooks,
  invocation,
  invoke,
  receiptPath,
  root,
  sandbox,
  stop,
  tmp,
  write,
} from "./runtime-fixture.ts";

const baseline = "oxlint-suppressions.json";
const debt = '{"src/example.ts":{"no-console":{"count":2}}}';
const read = "git status --short";
const silent = { status: 0, stderr: "", output: {} };

function withoutId(agent: AgentKind, command: string) {
  const payload = bash(agent, command);
  delete payload["tool_use_id"];
  if (agent === "agy") delete (payload["toolCall"] as Record<string, unknown>)["id"];
  return payload;
}

function stateFile(): string {
  const dir = path.dirname(receiptPath());
  return path.join(
    dir,
    readdirSync(dir).find((name) => /^cc-.*\.json$/.test(name))!,
  );
}

function unverified(): boolean {
  vi.stubEnv("TMPDIR", tmp);
  vi.stubEnv("TEMP", tmp);
  vi.stubEnv("TMP", tmp);
  try {
    return hasUnverifiedStop(root);
  } finally {
    vi.unstubAllEnvs();
  }
}

// Since #111 `baseline refresh` leaves a canonical-equivalent file alone, but
// Oxlint still rewrites a non-canonical baseline with nothing to prune.
describe.each(ALL_AGENTS)("%s ID-less prune of a non-canonical baseline", (agent) => {
  it("accepts the canonical rewrite with no stale suppression", () => {
    write("src/example.ts", "console.log(1);\n");
    write(baseline, '{"src/example.ts":{"no-console":{"count":1}}}\n');
    const payload = withoutId(agent, "oxlint --prune-suppressions");
    invoke(agent, "pre-bash", payload);
    execFileSync(
      process.execPath,
      [path.join(root, "node_modules/oxlint/bin/oxlint"), "--prune-suppressions"],
      {
        cwd: root,
      },
    );
    expect(readFileSync(path.join(root, baseline), "utf8")).toBe(
      formatSuppressions({ "src/example.ts": { "no-console": { count: 1 } } }),
    );
    expect(invoke(agent, "post-tool", { ...payload, result: "done" })).toEqual(silent);
    expect(invoke(agent, "stop", stop(agent))).toEqual(silent);
  });
});

it.each([
  ["a non-canonical rewrite", '{"src/example.ts":{"no-console":{"count":2}}}\n'],
  ["an extra field", '{"src/example.ts":{"no-console":{"count":2,"note":"x"}}}'],
])("keeps %s with unchanged counts protected", (_, contents) => {
  write(baseline, formatSuppressions(JSON.parse(debt)));
  const payload = withoutId("cc", "od-harness baseline refresh");
  invoke("cc", "pre-bash", payload);
  write(baseline, contents);
  expect(invoke("cc", "post-tool", payload).output["systemMessage"]).toContain(baseline);
  expect(invoke("cc", "stop", stop("cc")).output["reason"]).toContain(baseline);
});

it("advances an ID-less read for an identified prune", () => {
  write(baseline, debt);
  const reader = withoutId("cc", read);
  invoke("cc", "pre-bash", reader);
  expect(invoke("cc", "post-tool", reader)).toEqual(silent);
  const payload = bash("cc", "oxlint --prune-suppressions", root, "maintenance");
  invoke("cc", "pre-bash", payload);
  write(baseline, debt.replace("2", "1"));
  expect(invoke("cc", "post-tool", payload)).toEqual(silent);
  expect(invoke("cc", "stop", stop("cc"))).toEqual(silent);
});

it("accepts an ID-less refresh behind a package manager directory option", () => {
  write(baseline, debt);
  const payload = withoutId("cc", "pnpm -C . exec od-harness baseline refresh");
  invoke("cc", "pre-bash", payload);
  write(baseline, debt.replace("2", "1"));
  expect(invoke("cc", "post-tool", payload)).toEqual(silent);
  expect(invoke("cc", "stop", stop("cc"))).toEqual(silent);
});

it("compares managed roots after platform normalization", () => {
  expect(sameRoot("c:/work/repo", "C:\\work\\repo", "win32")).toBe(true);
  expect(sameRoot("C:/work/repo/.", "C:\\work\\repo\\", "win32")).toBe(true);
  expect(sameRoot("c:/work/other", "C:\\work\\repo", "win32")).toBe(false);
  expect(sameRoot("/work/repo/.", "/work/repo", "linux")).toBe(true);
  expect(sameRoot("/work/Repo", "/work/repo", "linux")).toBe(false);
});

describe("ID-less baseline move", () => {
  const before = {
    "src/a.ts": { "no-console": { count: 2 } },
    "src/c.ts": { eqeqeq: { count: 1 } },
  };
  const move = "od-harness baseline move src/a.ts src/b.ts";

  it.each(["cc", "codex", "agy"] as const)("accepts a pure move for %s", (agent) => {
    write(baseline, formatSuppressions(before));
    const payload = withoutId(agent, move);
    invoke(agent, "pre-bash", payload);
    write(
      baseline,
      formatSuppressions({ "src/b.ts": before["src/a.ts"], "src/c.ts": before["src/c.ts"] }),
    );
    expect(invoke(agent, "post-tool", { ...payload, result: "moved" })).toEqual(silent);
    expect(invoke(agent, "stop", stop(agent))).toEqual(silent);
  });

  it.each([
    ["growth", { "src/b.ts": { "no-console": { count: 3 } }, "src/c.ts": before["src/c.ts"] }],
    [
      "a changed neighbour",
      { "src/b.ts": before["src/a.ts"], "src/c.ts": { eqeqeq: { count: 0 } } },
    ],
    ["a merge", { "src/c.ts": { ...before["src/c.ts"], ...before["src/a.ts"] } }],
    ["a copy", { ...before, "src/b.ts": before["src/a.ts"] }],
  ])("reports %s at Post and Stop alike", (_, after) => {
    write(baseline, formatSuppressions(before));
    const payload = withoutId("cc", move);
    invoke("cc", "pre-bash", payload);
    write(baseline, formatSuppressions(after));
    expect(invoke("cc", "post-tool", payload).output["systemMessage"]).toContain(baseline);
    expect(invoke("cc", "stop", stop("cc")).output["reason"]).toContain(baseline);
  });
});

it("does not spend a Stop block on a concurrent tool edit", () => {
  // The Stop command delivers a real edit Post while the check is running.
  const post = invocation("cc", "post-tool");
  const script = path.join(sandbox, "concurrent.cjs");
  writeFileSync(
    script,
    `const { spawnSync } = require("node:child_process");
require("node:fs").writeFileSync("src/example.ts", "export const version = 3;\\n");
const r = spawnSync(${JSON.stringify(post.executable)}, ${JSON.stringify(post.args)}, {
  ...${JSON.stringify(post.options)}, input: ${JSON.stringify(JSON.stringify(edit("cc")))} });
process.exit(r.status === 0 ? 0 : 3);
`,
  );
  hooks({ stopCommand: [process.execPath, script] });
  write("src/example.ts", "export const version = 2;\n");
  invoke("cc", "post-tool", edit("cc"));
  const result = invoke("cc", "stop", stop("cc"));
  expect(decision(result)).toBe("allow");
  expect(result.output["systemMessage"]).toContain("NOT VERIFIED:");
  const state = JSON.parse(readFileSync(stateFile(), "utf8"));
  const key = realpathSync.native(root);
  expect(state.stopProgress[key].blocks).toBe(0);
  expect(state.repositories[key].dirty).toBe(true);
});

it("does not mark an advisory Stop unverified after its command restores the base", () => {
  hooks({
    mode: "advisory",
    stopCommand: [
      process.execPath,
      "-e",
      `require("node:fs").writeFileSync("src/example.ts", ${JSON.stringify(css)})`,
    ],
  });
  git("add", ".harness/config.json");
  git("commit", "-qm", "policy");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  write("src/example.ts", "export const version = 2;\n");
  invoke("cc", "post-tool", edit("cc"));
  expect(invoke("cc", "stop", stop("cc"))).toEqual(silent);
  expect(unverified()).toBe(false);
});

it("reports an evicted pre-upgrade linked snapshot against the main project", () => {
  hooks({});
  git("add", ".harness/config.json");
  git("commit", "-qm", "policy");
  const linked = path.join(sandbox, "linked");
  git("worktree", "add", "-qb", "linked", linked);
  invoke("cc", "pre-bash", bash("cc", "ls", linked, "linked-call"));
  invoke("cc", "pre-bash", bash("cc", "ls", root, "main-call"));
  const file = stateFile();
  const state = JSON.parse(readFileSync(file, "utf8"));
  const [legacy, current] = Object.values(state.pending) as Record<string, unknown>[][];
  const linkedKey = realpathSync.native(linked);
  expect(legacy!.map((s) => s["root"])).toContain(linkedKey);
  for (const snapshot of legacy!) {
    delete snapshot["projectRoot"];
    delete snapshot["created"];
  }
  state.pending = { legacy };
  for (let i = 0; i < 64; i++) state.pending[`fill:${i}`] = current;
  writeFileSync(file, JSON.stringify(state));
  const result = invoke("cc", "stop", stop("cc"));
  expect(result.output["systemMessage"]).toContain(linkedKey);
  const after = JSON.parse(readFileSync(file, "utf8"));
  expect(after.repositories[linkedKey].projectRoot).toBe(realpathSync.native(root));
});
