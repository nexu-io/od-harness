import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { childEnv } from "../../src/cli/child-env.ts";
import type { AgentKind } from "../../src/hook/types.ts";

const entry = new URL("../../src/hook/runtime/index.ts", import.meta.url);
const cli = fileURLToPath(new URL("../../src/cli/index.ts", import.meta.url));
const protectedFile = ".codex/hooks.json";
const content = "test edit contents";
// Log names and the report window follow the UTC day of Date.now(). Hook and report processes see
// Date.now() moved by one offset, fixed when this file loads, that puts the start of the run at noon
// UTC. A run that spans UTC midnight still writes and reads the files the tests name, and time keeps
// moving forward across processes. Only Date.now() moves, not file times, so this clock does not
// suit tests of lock expiry, Stop review leases or mtime windows.
const started = Date.now();
const startDay = new Date(started);
const noon = Date.UTC(startDay.getUTCFullYear(), startDay.getUTCMonth(), startDay.getUTCDate(), 12);
const clock = `const now = Date.now; Date.now = () => now() + ${noon - started};`;
const clockArgs = ["--import", `data:text/javascript,${encodeURIComponent(clock)}`];
let root: string;
let tmp: string;
let state: string;
let sandbox: string;
let nodeArgs: string[];

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(path.join(tmpdir(), "od-harness-log-")));
  root = path.join(sandbox, "repo");
  tmp = path.join(sandbox, "tmp");
  state = path.join(tmp, process.getuid ? `od-harness-${process.getuid()}` : "od-harness");
  nodeArgs = clockArgs;
  mkdirSync(root);
  mkdirSync(tmp);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
});

afterEach(() => rmSync(sandbox, { recursive: true, force: true }));

function env(mode = ""): NodeJS.ProcessEnv {
  return childEnv({
    CLAUDE_PROJECT_DIR: root,
    TMPDIR: tmp,
    TEMP: tmp,
    TMP: tmp,
    OD_HARNESS_HOOK_LOG: mode,
  });
}

function invoke(agent: AgentKind, event: "pre-bash" | "pre-edit", payload: unknown, mode = "") {
  const source = `import { runHook } from ${JSON.stringify(entry.href)}; await runHook(...process.argv.slice(1))`;
  const result = spawnSync(
    process.execPath,
    [...nodeArgs, "--input-type=module", "-e", source, agent, event],
    {
      cwd: root,
      env: env(mode),
      input: typeof payload === "string" ? payload : JSON.stringify(payload),
      encoding: "utf8",
    },
  );
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  expect(result.stderr).toBe("");
  return result.stdout;
}

function bash(agent: AgentKind, command: string) {
  return agent === "agy"
    ? { cwd: root, toolCall: { name: "run_command", args: { CommandLine: command } } }
    : { cwd: root, tool_name: "Bash", tool_input: { command } };
}

function edit(agent: AgentKind) {
  if (agent === "agy") {
    return {
      cwd: root,
      toolCall: { name: "write_file", args: { Path: protectedFile, Content: content } },
    };
  }
  return agent === "codex"
    ? {
        cwd: root,
        tool_name: "apply_patch",
        tool_input: {
          command: `*** Begin Patch\n*** Add File: ${protectedFile}\n+${content}\n*** End Patch`,
        },
      }
    : { cwd: root, tool_name: "Write", tool_input: { file_path: protectedFile, content } };
}

function report(args: string[], mode = "") {
  return spawnSync(process.execPath, [...nodeArgs, cli, "hooks", "report", ...args], {
    cwd: tmp,
    env: env(mode),
    encoding: "utf8",
  });
}

function expectReportAccessError(): void {
  const result = report(["--format", "json"]);
  expect(result.status).toBe(2);
  expect(result.stdout).toBe("");
  expect(result.stderr).toMatch(
    /^od-harness hooks report: Cannot read hook decision logs\. Set TMPDIR[^\r\n]+\r?\n$/,
  );
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function day(daysAgo = 0): string {
  return new Date(noon - daysAgo * 86_400_000).toISOString().slice(0, 10);
}

function todaysLog(): { file: string; text: string } {
  const names = readdirSync(state);
  expect(names).toEqual([`decisions-${day()}.jsonl`]);
  const file = path.join(state, names[0]!);
  return { file, text: readFileSync(file, "utf8") };
}

function rows(text: string): unknown[] {
  return text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as unknown);
}

describe("pre-tool decision logs", () => {
  it("logs script depth separately while keeping the legacy opaque-deny report group", () => {
    mkdirSync(path.join(root, ".harness"));
    writeFileSync(
      path.join(root, ".harness/config.json"),
      '{"hooks":{"denyDeepPackageScripts":true}}',
    );
    const scripts = Object.fromEntries(
      Array.from({ length: 9 }, (_, i) => [
        `step${i}`,
        i === 8 ? "echo ok" : `npm run step${i + 1}`,
      ]),
    );
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ scripts }));
    invoke("cc", "pre-bash", bash("cc", "npm run step0"), "1");
    const { file, text } = todaysLog();
    const reason = "Package script exceeded the analysis depth";
    expect(rows(text)).toMatchObject([{ decision: "deny", ruleId: "script-depth-deny", reason }]);
    expect(text).not.toContain("npm run");

    writeFileSync(file, text + fileRow("cc", "deny", "opaque-deny"));
    invoke("cc", "pre-bash", bash("cc", "npm run step0"), "full");
    const json = report(["--format", "json"], "full");
    expect(json.status).toBe(0);
    expect(JSON.parse(json.stdout)).toMatchObject({
      total: 3,
      groups: [{ agent: "cc", decision: "deny", ruleId: "opaque-deny", count: 3 }],
      topRules: [{ ruleId: "opaque-deny", count: 3, exampleReason: reason }],
      commandSamples: [{ ruleId: "script-depth-deny", command: "npm run step0" }],
    });
  });

  it.each([
    ["cc", "ask"],
    ["codex", "allow-with-notice"],
    ["agy", "deny"],
  ] as const)("records %s shell and edit decisions with their policy rules", (agent, decision) => {
    const command = "gh pr merge 123";
    invoke(agent, "pre-bash", bash(agent, command));
    invoke(agent, "pre-edit", edit(agent));
    const { file, text } = todaysLog();
    expect(rows(text)).toEqual([
      {
        time: expect.stringContaining(day()),
        agent,
        event: "pre-bash",
        decision,
        ruleId: "gh-pr-merge",
        reason: "Merge or approve pull request",
        repoHash: sha256(realpathSync.native(root)),
        targetHash: sha256(command),
      },
      {
        time: expect.stringContaining(day()),
        agent,
        event: "pre-edit",
        decision: "deny",
        ruleId: "edit-deny-file",
        reason: "Edit tool targeting D-class file",
        repoHash: sha256(realpathSync.native(root)),
        targetHash: sha256(protectedFile),
      },
    ]);
    expect(text).not.toContain(root);
    expect(text).not.toContain(protectedFile);
    expect(text).not.toContain(content);
    if (process.getuid) {
      expect(statSync(state).mode & 0o777).toBe(0o700);
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
  });

  it("leaves the state directory absent when logging is disabled", () => {
    invoke("cc", "pre-bash", bash("cc", "git status"), "0");
    invoke("cc", "pre-edit", edit("cc"), "0");
    expect(existsSync(state)).toBe(false);
    const result = report(["--format", "json"]);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ total: 0, groups: [], topRules: [] });
    expect(existsSync(state)).toBe(false);
  });

  it("keeps input-bearing reasons private and records bounded shell text only in full mode", () => {
    const command = "git -c core.hooksPath=fixture-only-marker status";
    expect(invoke("cc", "pre-bash", bash("cc", command))).toContain("fixture-only-marker");
    const long = `echo ${"x".repeat(2_000)}`;
    invoke("cc", "pre-bash", bash("cc", long), "full");
    invoke("codex", "pre-edit", edit("codex"), "full");
    const { text } = todaysLog();
    const [denied, allowed, patch] = rows(text);
    expect(denied).not.toHaveProperty("command");
    expect(allowed).toMatchObject({
      decision: "allow",
      ruleId: "allow",
      command: long.slice(0, 2_000),
      targetHash: sha256(long),
    });
    expect(patch).not.toHaveProperty("command");
    expect(text).not.toContain("fixture-only-marker");
    expect(text).not.toContain(content);
  });

  it("preserves the decision when the log cannot be opened", () => {
    const payload = bash("agy", "gh pr merge 123");
    const expected = invoke("agy", "pre-bash", payload, "0");
    mkdirSync(path.join(state, `decisions-${day()}.jsonl`), { recursive: true, mode: 0o700 });
    expect(invoke("agy", "pre-bash", payload)).toBe(expected);
  });

  it("records fail-closed input errors without payload or runtime error details", () => {
    expect(invoke("cc", "pre-edit", "invalid test payload")).toContain("command blocked");
    expect(rows(todaysLog().text)).toEqual([
      expect.objectContaining({
        decision: "deny",
        ruleId: "hook-error",
        repoHash: null,
        targetHash: null,
        reason: "The hook could not evaluate the tool call.",
      }),
    ]);
  });

  it("prunes expired logs only when creating today's file and keeps the daily size limit", () => {
    const payload = bash("codex", "git status");
    const file = path.join(state, `decisions-${day()}.jsonl`);
    const kept = path.join(state, `decisions-${day(13)}.jsonl`);
    const expired = path.join(state, `decisions-${day(14)}.jsonl`);
    const session = path.join(state, "cc-session.json");
    mkdirSync(state, { mode: 0o700 });
    for (const item of [kept, expired, session]) writeFileSync(item, "{}\n", { mode: 0o600 });
    invoke("codex", "pre-bash", payload);
    expect(existsSync(kept)).toBe(true);
    expect(existsSync(expired)).toBe(false);
    expect(existsSync(session)).toBe(true);
    expect(rows(readFileSync(file, "utf8"))).toHaveLength(1);

    writeFileSync(expired, "{}\n", { mode: 0o600 });
    truncateSync(file, 0);
    invoke("codex", "pre-bash", payload);
    expect(existsSync(expired)).toBe(true);
    expect(rows(readFileSync(file, "utf8"))).toHaveLength(1);

    truncateSync(file, 5 * 1024 * 1024 - 1);
    invoke("codex", "pre-bash", payload);
    expect(statSync(file).size).toBe(5 * 1024 * 1024 - 1);
    truncateSync(file, 5 * 1024 * 1024);
    invoke("codex", "pre-bash", payload);
    expect(statSync(file).size).toBe(5 * 1024 * 1024);
  });

  it.runIf(process.getuid !== undefined && process.getuid() !== 0)(
    "appends the first record even if the state directory cannot be listed for pruning",
    () => {
      mkdirSync(state, { mode: 0o300 });
      try {
        expect(() => readdirSync(state)).toThrow(expect.objectContaining({ code: "EACCES" }));
        invoke("cc", "pre-bash", bash("cc", "git status"));
      } finally {
        chmodSync(state, 0o700);
      }
      expect(rows(todaysLog().text)).toHaveLength(1);
    },
  );

  it.runIf(process.getuid !== undefined)(
    "keeps pre-tool decisions and skips state writes under a foreign non-sticky TMPDIR",
    () => {
      const legacy = path.join(tmp, "od-harness");
      mkdirSync(legacy, { mode: 0o700 });
      const payload = { ...bash("cc", "gh pr merge 123"), session_id: "fixture-session" };
      const expected = invoke("cc", "pre-bash", payload, "0");
      expect(expected).toContain('"ask"');
      rmSync(state, { recursive: true });

      const foreignParent = `
        import fs from "node:fs";
        import { syncBuiltinESMExports } from "node:module";
        const lstat = fs.lstatSync;
        fs.lstatSync = (file, ...args) => {
          const stat = lstat(file, ...args);
          if (file === ${JSON.stringify(tmp)}) stat.uid = process.getuid() + 1;
          return stat;
        };
        syncBuiltinESMExports();
      `;
      nodeArgs = [
        ...clockArgs,
        "--import",
        `data:text/javascript,${encodeURIComponent(foreignParent)}`,
      ];
      chmodSync(tmp, 0o777);
      expect(invoke("cc", "pre-bash", payload)).toBe(expected);
      expect(existsSync(state)).toBe(false);
      expectReportAccessError();

      chmodSync(tmp, 0o1777);
      expect(invoke("cc", "pre-bash", payload)).toBe(expected);
      expect(readdirSync(state).toSorted()).toEqual([
        `cc-${sha256(payload.session_id)}.json`,
        `decisions-${day()}.jsonl`,
      ]);
      expect(readdirSync(legacy)).toEqual([]);
      const result = report(["--format", "json"]);
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ total: 1 });
    },
  );
});

describe("hooks report", () => {
  it("reports group counts, ratios, ranked reasons and samples of interventions in full mode", () => {
    invoke("cc", "pre-bash", bash("cc", "git status"), "full");
    const { file, text } = todaysLog();
    writeFileSync(file, text.repeat(6) + "{\n");
    invoke("codex", "pre-bash", bash("codex", "gh pr merge 123"), "full");
    invoke("agy", "pre-bash", bash("agy", "gh pr merge 123"), "full");
    const yesterday = path.join(state, `decisions-${day(1)}.jsonl`);
    writeFileSync(yesterday, fileRow("cc", "deny", "git-bypass-hooks"), { mode: 0o600 });

    const json = report(["--format", "json"], "full");
    expect(json.status).toBe(0);
    expect(json.stderr).toBe("");
    const output = JSON.parse(json.stdout) as { commandSamples: unknown[] };
    expect(output).toMatchObject({
      ok: true,
      diagnostics: [],
      days: 14,
      total: 9,
      groups: [
        {
          agent: "agy",
          decision: "deny",
          ruleId: "gh-pr-merge",
          count: 1,
          ratio: 1 / 9,
          agentRatio: 1,
        },
        {
          agent: "cc",
          decision: "allow",
          ruleId: "allow",
          count: 6,
          ratio: 6 / 9,
          agentRatio: 6 / 7,
        },
        {
          agent: "cc",
          decision: "deny",
          ruleId: "git-bypass-hooks",
          count: 1,
          ratio: 1 / 9,
          agentRatio: 1 / 7,
        },
        {
          agent: "codex",
          decision: "allow-with-notice",
          ruleId: "gh-pr-merge",
          count: 1,
          ratio: 1 / 9,
          agentRatio: 1,
        },
      ],
      topRules: [
        {
          ruleId: "gh-pr-merge",
          count: 2,
          ratio: 2 / 9,
          exampleReason: "Merge or approve pull request",
        },
        { ruleId: "git-bypass-hooks", count: 1, ratio: 1 / 9, exampleReason: "Bypass git hooks" },
      ],
      notes: ["Skipped 1 invalid decision log rows."],
    });
    expect(output.commandSamples).toEqual([
      {
        agent: "codex",
        decision: "allow-with-notice",
        ruleId: "gh-pr-merge",
        command: "gh pr merge 123",
      },
      { agent: "agy", decision: "deny", ruleId: "gh-pr-merge", command: "gh pr merge 123" },
    ]);

    const recent = report(["--days", "1", "--format", "json"]);
    expect(recent.status).toBe(0);
    expect(JSON.parse(recent.stdout)).toMatchObject({
      total: 8,
      days: 1,
      summary: "8 recorded decisions over 1 UTC day",
    });
    expect(JSON.parse(recent.stdout)).not.toHaveProperty("commandSamples");
    const summary = report(["--days", "1"]);
    expect(summary.status).toBe(0);
    expect(summary.stdout).toMatch(/over 1 UTC day\b/);
    expect(summary.stdout).toContain("6 (75.00% overall, 100.00% of cc)");
    expect(summary.stdout).toContain('gh-pr-merge: 2 ("Merge or approve pull request")');
    expect(summary.stdout).not.toContain("git status");
  });

  it("limits full-mode command samples to the first five interventions with shell text", () => {
    mkdirSync(state, { mode: 0o700 });
    const commands = Array.from({ length: 6 }, (_, index) => `gh pr merge ${index + 1}`);
    writeFileSync(
      path.join(state, `decisions-${day()}.jsonl`),
      commands.map((command) => fileRow("cc", "ask", "gh-pr-merge", command)).join(""),
      { mode: 0o600 },
    );
    const result = report(["--format", "json"], "full");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      total: 6,
      commandSamples: commands.slice(0, 5).map((command) => ({ command })),
    });
  });

  it.runIf(process.getuid !== undefined).each(["directory", "log"])(
    "prints one actionable error for a linked %s",
    (kind) => {
      const target = path.join(sandbox, "target");
      if (kind === "directory") {
        mkdirSync(target, { mode: 0o700 });
        symlinkSync(target, state);
      } else {
        mkdirSync(state, { mode: 0o700 });
        writeFileSync(target, "{}\n", { mode: 0o600 });
        symlinkSync(target, path.join(state, `decisions-${day()}.jsonl`));
      }
      expectReportAccessError();
    },
  );

  it.runIf(process.getuid !== undefined)("prints one actionable error for a public log", () => {
    mkdirSync(state, { mode: 0o700 });
    const log = path.join(state, `decisions-${day()}.jsonl`);
    writeFileSync(log, "{}\n");
    chmodSync(log, 0o644);
    expectReportAccessError();
  });

  it.each([
    ["--days", "0"],
    ["--days", "1.5"],
    ["--days", "15"],
    ["--days", ""],
    ["--days", "0x7"],
    ["--days", "1e1"],
    ["--days", "+1"],
    ["--days", "1\n"],
    ["--format", "github"],
  ])("rejects %s %s as a usage error", (flag, value) => {
    const result = report([flag!, value!]);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/^od-harness: [^\r\n]+\nRun `od-harness --help` for usage\.\n$/);
  });
});

function fileRow(agent: AgentKind, decision: string, ruleId: string, command?: string): string {
  return `${JSON.stringify({ agent, decision, ruleId, reason: "Bypass git hooks", command })}\n`;
}
