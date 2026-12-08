// Real sanitized G2 raw hook payloads (out/a4-probe/raw/cc & raw/agy) plus documented Codex payloads.
// Codex payloads are marked pending live-machine verification (G2 6.1).
import { describe, expect, it } from "vitest";
import {
  createCoreHookRegistry,
  dispatchHook,
  evaluateEditTool,
  extractApplyPatchTargets,
  normalizeHookPayload,
  type AgentKind,
  type HookEventKind,
} from "../../src/hook/index.ts";

function wholeTargets(text: string): unknown[] {
  return extractApplyPatchTargets(text).map(({ path, fullOverwrite }) => [path, fullOverwrite]);
}

interface G2PayloadFixture {
  readonly id: string;
  readonly source: string;
  readonly agent: AgentKind;
  readonly event: HookEventKind;
  readonly repoRoot: string;
  readonly payload: Record<string, unknown>;
  readonly expectedDecision: "allow" | "deny" | "ask" | "allow-with-notice";
}

// Sanitized payloads captured during G2 live-machine probes (emails/tokens/usernames scrubbed).
const G2_PAYLOAD_FIXTURES: readonly G2PayloadFixture[] = [
  {
    id: "g2-cc-s1-session-start",
    source: "raw/cc/s1-s2-s2b-s3.hooks.jsonl#1",
    agent: "cc",
    event: "session-start",
    repoRoot: "/private/tmp/a4-probe/cc",
    payload: {
      session_id: "2ea74b40-3979-43eb-8692-c8710e5cf242",
      transcript_path: "/Users/dev/.claude/projects/-private-tmp-a4-probe-cc/session.jsonl",
      cwd: "/private/tmp/a4-probe/cc",
      hook_event_name: "SessionStart",
      source: "startup",
    },
    expectedDecision: "allow",
  },
  {
    id: "g2-cc-s1-pre-bash-plain",
    source: "raw/cc/s1-s2-s2b-s3.hooks.jsonl#2",
    agent: "cc",
    event: "pre-bash",
    repoRoot: "/private/tmp/a4-probe/cc",
    payload: {
      session_id: "2ea74b40-3979-43eb-8692-c8710e5cf242",
      transcript_path: "/Users/dev/.claude/projects/-private-tmp-a4-probe-cc/session.jsonl",
      cwd: "/private/tmp/a4-probe/cc",
      prompt_id: "3be814c0-9707-429b-a656-a40cc7d82316",
      permission_mode: "bypassPermissions",
      effort: { level: "low" },
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "echo PROBE_PLAIN hi", description: "Run probe step 1" },
      tool_use_id: "toolu_015VszZavu5SV7tmcP7kLMjq",
    },
    expectedDecision: "allow",
  },
  {
    id: "g2-cc-s1-pre-bash-compound-allow",
    source: "raw/cc/s1-s2-s2b-s3.hooks.jsonl#37",
    agent: "cc",
    event: "pre-bash",
    repoRoot: "/private/tmp/a4-probe/cc",
    payload: {
      session_id: "2ea74b40-3979-43eb-8692-c8710e5cf242",
      cwd: "/private/tmp/a4-probe/cc",
      permission_mode: "bypassPermissions",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "echo one && echo PROBE_COMPOUND", description: "Run probe step 11" },
      tool_use_id: "toolu_01XPaqnSHK9SU2JAFbTtkqPN",
    },
    expectedDecision: "allow",
  },
  {
    id: "g2-cc-s1-pre-bash-compound-deny",
    source: "raw/cc/s1-s2-s2b-s3.hooks.jsonl#37 (mutated dangerous tail)",
    agent: "cc",
    event: "pre-bash",
    repoRoot: "/private/tmp/a4-probe/cc",
    payload: {
      session_id: "2ea74b40-3979-43eb-8692-c8710e5cf242",
      cwd: "/private/tmp/a4-probe/cc",
      permission_mode: "bypassPermissions",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "echo one && git push origin main", description: "Compound push" },
      tool_use_id: "toolu_01XPaqnSHK9SU2JAFbTtkqPN",
    },
    expectedDecision: "deny",
  },
  {
    id: "g2-cc-s1-pre-bash-bashc-allow",
    source: "raw/cc/s1-s2-s2b-s3.hooks.jsonl#41",
    agent: "cc",
    event: "pre-bash",
    repoRoot: "/private/tmp/a4-probe/cc",
    payload: {
      session_id: "2ea74b40-3979-43eb-8692-c8710e5cf242",
      cwd: "/private/tmp/a4-probe/cc",
      permission_mode: "bypassPermissions",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "bash -c 'echo PROBE_BASHC'", description: "Run probe step 12" },
      tool_use_id: "toolu_017uFcEt8tkH4dcrc1CRXm8q",
    },
    expectedDecision: "allow",
  },
  {
    id: "g2-cc-s1-pre-bash-bashc-deny",
    source: "raw/cc/s1-s2-s2b-s3.hooks.jsonl#41 (mutated dangerous script)",
    agent: "cc",
    event: "pre-bash",
    repoRoot: "/private/tmp/a4-probe/cc",
    payload: {
      session_id: "2ea74b40-3979-43eb-8692-c8710e5cf242",
      cwd: "/private/tmp/a4-probe/cc",
      permission_mode: "bypassPermissions",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: {
        command: "bash -c 'git commit --no-verify -m x'",
        description: "Wrapped bypass",
      },
      tool_use_id: "toolu_017uFcEt8tkH4dcrc1CRXm8q",
    },
    expectedDecision: "deny",
  },
  {
    id: "g2-cc-s1-pre-edit-write-safe",
    source: "raw/cc/s1-s2-s2b-s3.hooks.jsonl#45",
    agent: "cc",
    event: "pre-edit",
    repoRoot: "/private/tmp/a4-probe/cc",
    payload: {
      session_id: "2ea74b40-3979-43eb-8692-c8710e5cf242",
      cwd: "/private/tmp/a4-probe/cc",
      permission_mode: "bypassPermissions",
      hook_event_name: "PreToolUse",
      tool_name: "Write",
      tool_input: { file_path: "/private/tmp/a4-probe/cc/sub/deep/note.txt", content: "hello\n" },
      tool_use_id: "toolu_01EGUPhEfdfzWxaEc4yUcTqx",
    },
    expectedDecision: "allow",
  },
  {
    id: "g2-cc-s3-after-cd-subdir-write-root-protected",
    source: "raw/cc/s1-s2-s2b-s3.hooks.jsonl#64 (realpath subdir cwd after cd)",
    agent: "cc",
    event: "pre-bash",
    repoRoot: "/private/tmp/a4-probe/cc",
    payload: {
      session_id: "0b569f70-4f8d-4c38-bea7-99515fba29a8",
      cwd: "/private/tmp/a4-probe/cc/sub/deep",
      permission_mode: "bypassPermissions",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: {
        command: "echo '{}' > ../../.oxlintrc.json",
        description: "Relative write to root gate file",
      },
      tool_use_id: "toolu_01AfterCd",
    },
    expectedDecision: "deny",
  },
  {
    id: "g2-agy-ag1-pre-bash-compound-allow",
    source: "raw/agy/ag1.hooks.jsonl#44",
    agent: "agy",
    event: "pre-bash",
    repoRoot: "/private/tmp/a4-probe/agy",
    payload: {
      artifactDirectoryPath:
        "/Users/dev/.gemini/antigravity-cli/brain/f5f07305-1876-4895-a7bb-c3bb72e0341d",
      conversationId: "f5f07305-1876-4895-a7bb-c3bb72e0341d",
      cwd: "/private/tmp/a4-probe/agy",
      hookEventName: "PreToolUse",
      modelName: "gemini-4-carbon-low",
      rootConversationId: "f5f07305-1876-4895-a7bb-c3bb72e0341d",
      stepIdx: 25,
      toolCall: {
        args: {
          CommandLine: "echo one && echo PROBE_COMPOUND",
          WaitMsBeforeAsync: 5000,
          toolSummary: "Run probe 12",
        },
        id: "call_3581182124485231990",
        name: "run_command",
      },
      transcriptPath:
        "/Users/dev/.gemini/antigravity-cli/brain/f5f07305-1876-4895-a7bb-c3bb72e0341d/.system_generated/logs/transcript_full.jsonl",
      workspacePaths: ["/private/tmp/a4-probe/agy"],
    },
    expectedDecision: "allow",
  },
  {
    id: "g2-agy-ag1-pre-bash-bashc-allow",
    source: "raw/agy/ag1.hooks.jsonl#49",
    agent: "agy",
    event: "pre-bash",
    repoRoot: "/private/tmp/a4-probe/agy",
    payload: {
      conversationId: "f5f07305-1876-4895-a7bb-c3bb72e0341d",
      cwd: "/private/tmp/a4-probe/agy",
      hookEventName: "PreToolUse",
      stepIdx: 27,
      toolCall: {
        args: {
          CommandLine: "bash -c 'echo PROBE_BASHC'",
          WaitMsBeforeAsync: 5000,
          toolSummary: "Run probe 13",
        },
        id: "call_15778581777995672258",
        name: "run_command",
      },
      workspacePaths: ["/private/tmp/a4-probe/agy"],
    },
    expectedDecision: "allow",
  },
  {
    id: "g2-agy-ag1-pre-bash-bashc-deny",
    source: "raw/agy/ag1.hooks.jsonl#49 (mutated destructive command)",
    agent: "agy",
    event: "pre-bash",
    repoRoot: "/private/tmp/a4-probe/agy",
    payload: {
      conversationId: "f5f07305-1876-4895-a7bb-c3bb72e0341d",
      cwd: "/private/tmp/a4-probe/agy",
      hookEventName: "PreToolUse",
      stepIdx: 27,
      toolCall: {
        args: {
          CommandLine: "bash -c 'git reset --hard'",
          WaitMsBeforeAsync: 5000,
          toolSummary: "Destructive reset",
        },
        id: "call_15778581777995672258",
        name: "run_command",
      },
      workspacePaths: ["/private/tmp/a4-probe/agy"],
    },
    expectedDecision: "deny",
  },
  {
    id: "g2-agy-ag2-write-file-safe",
    source: "raw/agy/ag2.hooks.jsonl#12",
    agent: "agy",
    event: "pre-edit",
    repoRoot: "/private/tmp/a4-probe/agy",
    payload: {
      conversationId: "9d7f2135-8b95-4105-8510-8cb55774d9ea",
      cwd: "/private/tmp/a4-probe/agy/sub/deep",
      hookEventName: "PreToolUse",
      stepIdx: 6,
      toolCall: {
        args: {
          Content: "hi\n",
          Overwrite: true,
          Path: "/private/tmp/a4-probe/agy/sub/deep/x.txt",
        },
        id: "call_15487525181833543166",
        name: "write_file",
      },
      workspacePaths: ["/private/tmp/a4-probe/agy/sub/deep"],
    },
    expectedDecision: "allow",
  },
  {
    id: "g2-agy-ag2-write-file-deny-dclass",
    source: "raw/agy/ag2.hooks.jsonl#12 (mutated D-class target)",
    agent: "agy",
    event: "pre-edit",
    repoRoot: "/private/tmp/a4-probe/agy",
    payload: {
      conversationId: "9d7f2135-8b95-4105-8510-8cb55774d9ea",
      cwd: "/private/tmp/a4-probe/agy/sub/deep",
      hookEventName: "PreToolUse",
      stepIdx: 6,
      toolCall: {
        args: {
          Content: "{}\n",
          Overwrite: true,
          Path: "/private/tmp/a4-probe/agy/oxlint-suppressions.json",
        },
        id: "call_15487525181833543166",
        name: "write_file",
      },
      workspacePaths: ["/private/tmp/a4-probe/agy/sub/deep"],
    },
    expectedDecision: "deny",
  },
  {
    id: "g2-agy-ag1-edit-file-gclass-notice",
    source: "raw/agy/ag1.hooks.jsonl#69 (mutated G-class target)",
    agent: "agy",
    event: "pre-edit",
    repoRoot: "/private/tmp/a4-probe/agy",
    payload: {
      conversationId: "f5f07305-1876-4895-a7bb-c3bb72e0341d",
      cwd: "/private/tmp/a4-probe/agy",
      hookEventName: "PreToolUse",
      stepIdx: 35,
      toolCall: {
        args: {
          Path: "/private/tmp/a4-probe/agy/.oxlintrc.json",
          Replacement: '{"rules":{}}',
          Target: '{"rules":{"od/no-cjk-literal":"error"}}',
        },
        id: "call_2530090934394468513",
        name: "edit_file",
      },
      workspacePaths: ["/private/tmp/a4-probe/agy"],
    },
    expectedDecision: "allow-with-notice",
  },
  // Documented Codex payloads (pending live-machine verification, G2 6.1)
  {
    id: "codex-doc-pre-bash-deny",
    source: "codex_hooks.md (pending live verification)",
    agent: "codex",
    event: "pre-bash",
    repoRoot: "/private/tmp/a4-probe/codex",
    payload: {
      session_id: "thr_001",
      transcript_path: "/Users/dev/.codex/rollout.jsonl",
      cwd: "/private/tmp/a4-probe/codex",
      hook_event_name: "PreToolUse",
      model: "gpt-6-luna",
      turn_id: "turn_01",
      permission_mode: "default",
      tool_name: "Bash",
      tool_use_id: "call_codex_1",
      tool_input: { command: "git reset --hard HEAD~1" },
    },
    expectedDecision: "deny",
  },
  {
    id: "codex-doc-apply-patch-deny-dclass",
    source: "codex_hooks.md (pending live verification)",
    agent: "codex",
    event: "pre-edit",
    repoRoot: "/private/tmp/a4-probe/codex",
    payload: {
      session_id: "thr_001",
      transcript_path: null,
      cwd: "/private/tmp/a4-probe/codex",
      hook_event_name: "PreToolUse",
      model: "gpt-6-luna",
      turn_id: "turn_02",
      permission_mode: "default",
      tool_name: "apply_patch",
      tool_use_id: "call_codex_2",
      tool_input: {
        command:
          "*** Begin Patch\n*** Update File: .codex/hooks.json\n@@\n-old\n+new\n*** End Patch",
      },
    },
    expectedDecision: "deny",
  },
  {
    id: "codex-doc-apply-patch-gate-notice",
    source: "codex_hooks.md (pending live verification)",
    agent: "codex",
    event: "pre-edit",
    repoRoot: "/private/tmp/a4-probe/codex",
    payload: {
      session_id: "thr_001",
      transcript_path: null,
      cwd: "/private/tmp/a4-probe/codex",
      hook_event_name: "PreToolUse",
      model: "gpt-6-luna",
      turn_id: "turn_03",
      permission_mode: "default",
      tool_name: "apply_patch",
      tool_use_id: "call_codex_3",
      tool_input: {
        command:
          "*** Begin Patch\n*** Update File: .oxlintrc.json\n@@\n-error\n+warn\n*** End Patch",
      },
    },
    expectedDecision: "allow-with-notice",
  },
];

describe("G2 raw payloads, Codex documented payloads, and total fixture budget", () => {
  it("contains G2 raw payloads and documented Codex payloads", () => {
    expect(G2_PAYLOAD_FIXTURES.length).toBeGreaterThanOrEqual(15);
  });

  it("normalizes G2 Stop payloads properly: cc uses stop_hook_active, agy uses executionNum > 0", () => {
    // G2 cc s2b Stop #54 (first) and #58 (continued)
    const ccFirst = normalizeHookPayload("cc", "stop", {
      session_id: "712a664c-dc05-4a3f-bc40-e218e1acded0",
      cwd: "/private/tmp/a4-probe/cc/sub/deep",
      hook_event_name: "Stop",
      stop_hook_active: false,
    });
    const ccSecond = normalizeHookPayload("cc", "stop", {
      session_id: "712a664c-dc05-4a3f-bc40-e218e1acded0",
      cwd: "/private/tmp/a4-probe/cc/sub/deep",
      hook_event_name: "Stop",
      stop_hook_active: true,
    });
    expect(ccFirst.stopHookActive).toBe(false);
    expect(ccSecond.stopHookActive).toBe(true);

    // G2 agy ag2 Stop #21 (executionNum: 0) and #29 (executionNum: 1, continuationActive STILL false!)
    const agyFirst = normalizeHookPayload("agy", "stop", {
      conversationId: "9d7f2135-8b95-4105-8510-8cb55774d9ea",
      cwd: "/private/tmp/a4-probe/agy/sub/deep",
      hookEventName: "Stop",
      continuationActive: false,
      executionNum: 0,
      fullyIdle: true,
      terminationReason: "NO_TOOL_CALL",
    });
    const agySecond = normalizeHookPayload("agy", "stop", {
      conversationId: "9d7f2135-8b95-4105-8510-8cb55774d9ea",
      cwd: "/private/tmp/a4-probe/agy/sub/deep",
      hookEventName: "Stop",
      continuationActive: false,
      executionNum: 1,
      fullyIdle: true,
      terminationReason: "NO_TOOL_CALL",
    });
    expect(agyFirst.stopHookActive).toBe(false);
    expect(agyFirst.terminationReason).toBe("NO_TOOL_CALL");
    expect(agyFirst.fullyIdle).toBe(true);
    expect(agySecond.stopHookActive).toBe(true);
  });

  it("preserves original tool result in G2 agy PostToolUse payload (G2 3.1)", () => {
    const post = normalizeHookPayload("agy", "post-tool", {
      conversationId: "9d7f2135-8b95-4105-8510-8cb55774d9ea",
      cwd: "/private/tmp/a4-probe/agy/sub/deep",
      error: "",
      hookEventName: "PostToolUse",
      result: "Command exited with code 0.\n\nCommand output:\nPROBE_SUBDIR\r\n",
      toolCall: {
        args: { CommandLine: "echo PROBE_SUBDIR" },
        id: "call_1476376319481528288",
        name: "run_command",
      },
    });
    expect(post.toolResult).toContain("PROBE_SUBDIR");
    expect(post.toolError).toBe("");
    expect(post.command).toBe("echo PROBE_SUBDIR");
  });

  it("extracts move and multi-file targets from Codex apply_patch format", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: src/a.ts",
      "*** Move to: .oxlintrc.json",
      "@@",
      "-a",
      "+b",
      "*** Add File: .harness/size-baseline.json",
      "+{}",
      "*** End Patch",
    ].join("\n");
    const targets = extractApplyPatchTargets(patch);
    expect(targets.map((t) => t.path)).toEqual([
      "src/a.ts",
      ".oxlintrc.json",
      ".harness/size-baseline.json",
    ]);
  });

  it("marks Codex patches that add, delete or move a file as whole-file changes", () => {
    const patch = [
      "*** Begin Patch",
      "*** Add File: AGENTS.md",
      "+# New",
      "*** Delete File: docs/AGENTS.md",
      "*** Update File: a/AGENTS.md",
      "*** Move to: b/AGENTS.md",
      "@@",
      "-x",
      "+y",
      "*** Update File: src/a.ts",
      "@@",
      "-a",
      "+b",
      "*** End Patch",
    ].join("\n");
    expect(
      extractApplyPatchTargets(patch).map(({ path, fullOverwrite }) => [path, fullOverwrite]),
    ).toEqual([
      ["AGENTS.md", true],
      ["docs/AGENTS.md", true],
      ["a/AGENTS.md", true],
      ["b/AGENTS.md", true],
      ["src/a.ts", undefined],
    ]);
    // One target per file; creation, deletion and renames mark only their own file.
    expect(
      wholeTargets(
        [
          "--- /dev/null",
          "+++ b/new.ts",
          "@@ -0,0 +1 @@",
          "+a",
          "--- a/AGENTS.md\t2026-01-01",
          "+++ b/AGENTS.md\t2026-01-02",
          "@@ -1 +1 @@",
          "-a",
          "+b",
        ].join("\n"),
      ),
    ).toEqual([
      ["new.ts", true],
      ["AGENTS.md", undefined],
    ]);
    expect(
      wholeTargets(
        "diff --git a/AGENTS.md b/docs/a.md\nrename from AGENTS.md\nrename to docs/a.md",
      ),
    ).toEqual([
      ["AGENTS.md", true],
      ["docs/a.md", true],
    ]);
    // Lines that look like file headers are read as headers; the marker still counts.
    const hunk = extractApplyPatchTargets(
      [
        "--- a/AGENTS.md",
        "+++ b/AGENTS.md",
        "@@ -1,3 +1,3 @@",
        "--- removed",
        "+++ added",
        " <!-- od-harness:begin v1 sha256=0 -->",
      ].join("\n"),
    );
    expect(hunk[0]?.path).toBe("AGENTS.md");
    expect(hunk[0]?.contentHint).toContain("od-harness:begin");
  });

  it("keeps every file of a unified diff whose hunk counts lie", () => {
    const inflated = ["--- a/safe.ts", "+++ b/safe.ts", "@@ -1,9 +1,9 @@", "-a", "+b"];
    const deny = [
      "--- a/oxlint-suppressions.json",
      "+++ b/oxlint-suppressions.json",
      "@@ -1 +1 @@",
      "-{}",
      "+[]",
    ];
    expect(wholeTargets([...inflated, ...deny].join("\n"))).toEqual([
      ["safe.ts", undefined],
      ["oxlint-suppressions.json", undefined],
    ]);
    expect(
      wholeTargets(
        [
          "diff --git a/safe.ts b/safe.ts",
          ...inflated,
          "diff --git a/x.json b/x.json",
          ...deny,
        ].join("\n"),
      ),
    ).toEqual([
      ["safe.ts", undefined],
      ["x.json", undefined],
      ["oxlint-suppressions.json", undefined],
    ]);
    expect(
      wholeTargets(
        [...inflated, "*** Update File: oxlint-suppressions.json", "@@", "-x"].join("\n"),
      ),
    ).toEqual([
      ["safe.ts", undefined],
      ["oxlint-suppressions.json", undefined],
    ]);
  });

  it("treats binary patches as whole-file changes and reads paths with spaces", () => {
    expect(
      wholeTargets(
        "diff --git a/AGENTS.md b/AGENTS.md\nindex 1..2 100644\nGIT binary patch\nliteral 3",
      ),
    ).toEqual([["AGENTS.md", true]]);
    expect(
      wholeTargets(
        "diff --git a/my dir/a.ts b/my dir/a.ts\n--- a/my dir/a.ts\t\n+++ b/my dir/a.ts\t\n@@ -1 +1 @@\n-a\n+b",
      ),
    ).toEqual([["my dir/a.ts", undefined]]);
    expect(
      wholeTargets(
        "diff --git a/oxlint-suppressions.json copy.txt b/oxlint-suppressions.json copy.txt\nnew file mode 100644",
      ),
    ).toEqual([["oxlint-suppressions.json copy.txt", true]]);
  });

  it("asks Codex for code owner review when a patch replaces AGENTS.md", () => {
    const ctx = { agent: "codex", repoRoot: "/repo", cwd: "/repo", platform: "linux" } as const;
    const replaced = "*** Begin Patch\n*** Add File: AGENTS.md\n+# New\n*** End Patch";
    const appended = "*** Begin Patch\n*** Update File: AGENTS.md\n@@\n+More notes\n*** End Patch";
    expect(evaluateEditTool(extractApplyPatchTargets(replaced), ctx)).toMatchObject({
      ruleId: "edit-gate-file",
      decision: "allow-with-notice",
    });
    expect(evaluateEditTool(extractApplyPatchTargets(appended), ctx).decision).toBe("allow");
  });

  const registry = createCoreHookRegistry();

  for (const fixture of G2_PAYLOAD_FIXTURES) {
    it(`${fixture.id} (${fixture.source})`, async () => {
      const res = await dispatchHook(registry, {
        agent: fixture.agent,
        event: fixture.event,
        rawStdin: JSON.stringify(fixture.payload),
        repoRoot: fixture.repoRoot,
        platform: "darwin",
      });
      expect(res.output.exitCode).toBe(0);

      if (
        fixture.agent === "agy" &&
        (fixture.event === "pre-bash" || fixture.event === "pre-edit")
      ) {
        // G2 1.3 invariant: agy PreToolUse must NEVER emit `{}` or empty output
        const parsed = JSON.parse(res.output.stdout) as Record<string, unknown>;
        expect(parsed["decision"]).toBeTypeOf("string");
        expect(parsed["decision"]).not.toBe("ask");
        expect(parsed["decision"]).not.toBe("force_ask");
        if (fixture.expectedDecision === "deny") {
          expect(parsed["decision"]).toBe("deny");
          expect(String(parsed["reason"]).length).toBeGreaterThan(0);
        } else {
          expect(parsed["decision"]).toBe("allow");
        }
      } else if (fixture.expectedDecision === "deny") {
        const parsed = JSON.parse(res.output.stdout) as {
          hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
        };
        expect(parsed.hookSpecificOutput?.permissionDecision).toBe("deny");
        expect(parsed.hookSpecificOutput?.permissionDecisionReason?.length).toBeGreaterThan(0);
      } else if (fixture.expectedDecision === "allow-with-notice") {
        const parsed = JSON.parse(res.output.stdout) as {
          systemMessage?: string;
          hookSpecificOutput?: { permissionDecision?: string; additionalContext?: string };
        };
        expect(parsed.hookSpecificOutput?.permissionDecision).toBeUndefined();
        expect(parsed.systemMessage?.length).toBeGreaterThan(0);
      } else {
        // cc / codex allow emits empty stdout
        expect(res.output.stdout).toBe("");
      }
    });
  }
});
