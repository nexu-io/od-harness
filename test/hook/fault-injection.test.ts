// Plan 2.4.3 fault-injection suite over every registered handler and all three agents.
// Verifies:
// - PreToolUse errors ALWAYS deny (cc/codex permissionDecision: "deny", agy decision: "deny");
// - Stop, PostToolUse, SessionStart, PreInvocation errors ALWAYS fail-open with a visible notice;
// - agy PreToolUse NEVER emits `{}` or `ask`/`force_ask` on any path;
// - codex PreToolUse NEVER emits `ask` or unsupported fields (`continue`, `stopReason`, `suppressOutput`);
// - Single emission and EPIPE-safe stdout error handling.
import { describe, expect, it } from "vitest";
import {
  ALL_AGENTS,
  ALL_HOOK_EVENTS,
  DEFAULT_DEADLINE_MS,
  HookPayloadError,
  MAX_STDIN_BYTES,
  createCoreHookRegistry,
  defineHook,
  dispatchHook,
  isAgentKind,
  isHookEventKind,
  isPreToolEvent,
  renderHookErrorOutput,
  renderHookOutput,
  renderUnknownRouteError,
  type AgentKind,
  type HookEventKind,
  type HookRegistry,
  type RenderedHookOutput,
} from "../../src/hook/index.ts";

function validStdinFor(agent: AgentKind, event: HookEventKind): string {
  if (agent === "agy") {
    if (event === "pre-bash") {
      return JSON.stringify({
        conversationId: "conv-1",
        cwd: "/repo",
        hookEventName: "PreToolUse",
        toolCall: { id: "c1", name: "run_command", args: { CommandLine: "echo hi" } },
      });
    }
    if (event === "pre-edit") {
      return JSON.stringify({
        conversationId: "conv-1",
        cwd: "/repo",
        hookEventName: "PreToolUse",
        toolCall: { id: "c2", name: "write_file", args: { Path: "/repo/a.ts", Content: "x" } },
      });
    }
    return JSON.stringify({
      conversationId: "conv-1",
      cwd: "/repo",
      hookEventName: event,
      executionNum: 0,
      fullyIdle: true,
      terminationReason: "NO_TOOL_CALL",
    });
  }

  if (event === "pre-bash") {
    return JSON.stringify({
      session_id: "sess-1",
      cwd: "/repo",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "echo hi" },
    });
  }
  if (event === "pre-edit") {
    return JSON.stringify({
      session_id: "sess-1",
      cwd: "/repo",
      hook_event_name: "PreToolUse",
      tool_name: agent === "codex" ? "apply_patch" : "Edit",
      tool_input:
        agent === "codex"
          ? { command: "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-a\n+b\n*** End Patch" }
          : { file_path: "/repo/src/a.ts", old_string: "a", new_string: "b" },
    });
  }
  return JSON.stringify({
    session_id: "sess-1",
    cwd: "/repo",
    hook_event_name: event,
    stop_hook_active: false,
  });
}

function assertErrorOutputContract(
  agent: AgentKind,
  event: HookEventKind,
  output: RenderedHookOutput,
  label: string,
): void {
  expect(output.exitCode, `${label} exitCode`).toBe(0);
  const parsed = JSON.parse(output.stdout) as Record<string, unknown>;

  if (isPreToolEvent(event)) {
    if (agent === "agy") {
      expect(parsed["decision"], `${label} agy decision`).toBe("deny");
      expect(String(parsed["reason"] ?? ""), `${label} agy reason`).toContain(
        "od-harness hook error",
      );
      expect(output.stdout.trim(), `${label} agy never empty object`).not.toBe("{}");
    } else {
      const hso = parsed["hookSpecificOutput"] as Record<string, unknown> | undefined;
      expect(hso?.["permissionDecision"], `${label} ${agent} deny`).toBe("deny");
      expect(String(hso?.["permissionDecisionReason"] ?? ""), `${label} reason`).toContain(
        "od-harness hook error",
      );
      if (agent === "codex") {
        expect(parsed["continue"]).toBeUndefined();
        expect(parsed["stopReason"]).toBeUndefined();
        expect(parsed["suppressOutput"]).toBeUndefined();
      }
    }
  } else {
    // Non-PreToolUse events MUST fail open (never block/continue) with a visible warning!
    if (agent === "agy") {
      expect(parsed["decision"], `${label} agy non-pretool must not continue`).not.toBe("continue");
      if (event === "session-start" || event === "pre-invocation") {
        expect(Array.isArray(parsed["injectSteps"]), `${label} agy injectSteps`).toBe(true);
      } else {
        expect(output.stderr, `${label} agy warning on stderr`).toContain(
          "od-harness hook warning",
        );
      }
    } else {
      expect(parsed["decision"], `${label} ${agent} non-pretool must not block`).not.toBe("block");
      expect(String(parsed["systemMessage"] ?? ""), `${label} systemMessage`).toContain(
        "od-harness hook warning",
      );
    }
  }
}

describe("Plan 2.4.3 fault-injection suite across all registered handlers and agents", () => {
  const coreRegistry = createCoreHookRegistry();

  it("validates guards, constants, and pre-built fallback outputs", () => {
    expect(MAX_STDIN_BYTES).toBe(1024 * 1024);
    expect(DEFAULT_DEADLINE_MS).toEqual({ cc: 4000, codex: 8000, agy: 8000 });
    expect(isAgentKind("cc")).toBe(true);
    expect(isAgentKind("bogus")).toBe(false);
    expect(isHookEventKind("pre-bash")).toBe(true);
    expect(isHookEventKind("bogus")).toBe(false);
    expect(new HookPayloadError("EMPTY_STDIN", "empty").code).toBe("EMPTY_STDIN");

    for (const event of ALL_HOOK_EVENTS) {
      for (const agent of ALL_AGENTS) {
        assertErrorOutputContract(
          agent,
          event,
          coreRegistry[event].prebuiltFallback[agent],
          `prebuilt ${agent}/${event}`,
        );
      }
    }
  });

  for (const event of ALL_HOOK_EVENTS) {
    for (const agent of ALL_AGENTS) {
      describe(`${agent} / ${event}`, () => {
        it("handles synchronous throw inside handler", async () => {
          const throwingHook = defineHook({
            event,
            handler() {
              throw new Error("simulated sync crash");
            },
          });
          const res = await throwingHook.execute({
            agent,
            rawStdin: validStdinFor(agent, event),
            repoRoot: "/repo",
          });
          assertErrorOutputContract(agent, event, res.output, `sync-throw ${agent}/${event}`);
        });

        it("handles async rejection (e.g. git not in PATH)", async () => {
          const rejectingHook = defineHook({
            event,
            async handler() {
              throw Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" });
            },
          });
          const res = await rejectingHook.execute({
            agent,
            rawStdin: validStdinFor(agent, event),
            repoRoot: "/repo",
          });
          assertErrorOutputContract(agent, event, res.output, `git-enoent ${agent}/${event}`);
        });

        it("handles empty stdin, invalid JSON, non-object JSON, and oversize stdin (> 1 MiB)", async () => {
          const badInputs = [
            "",
            "   \r\n  ",
            '{"decision": ',
            "[]",
            "42",
            "x".repeat(MAX_STDIN_BYTES + 16),
          ];
          for (const rawStdin of badInputs) {
            const res = await dispatchHook(coreRegistry, {
              agent,
              event,
              rawStdin,
              repoRoot: "/repo",
            });
            assertErrorOutputContract(agent, event, res.output, `bad-stdin ${agent}/${event}`);
          }
        });

        it("handles unreadable config (loadConfig throws)", async () => {
          const res = await dispatchHook(coreRegistry, {
            agent,
            event,
            rawStdin: validStdinFor(agent, event),
            repoRoot: "/repo",
            loadConfig() {
              throw new Error("EACCES: cannot read .harness/config.json");
            },
          });
          assertErrorOutputContract(agent, event, res.output, `config-error ${agent}/${event}`);
        });

        it("handles internal deadline expiration with single emission", async () => {
          const timeoutCallbacks: (() => void)[] = [];
          let emitCount = 0;
          const slowHook = defineHook({
            event,
            handler() {
              return new Promise(() => {
                // Never resolves; deadline must trigger
              });
            },
          });
          const promise = slowHook.execute({
            agent,
            rawStdin: validStdinFor(agent, event),
            repoRoot: "/repo",
            deadlineMs: 50,
            scheduleTimeout(_ms, onTimeout) {
              timeoutCallbacks.push(onTimeout);
              return () => {
                timeoutCallbacks.length = 0;
              };
            },
            io: {
              writeStdout() {
                emitCount++;
              },
              writeStderr() {
                // stderr may accompany stdout for agy non-pretool warnings
              },
            },
          });
          expect(timeoutCallbacks).toHaveLength(1);
          timeoutCallbacks[0]?.();
          const res = await promise;
          expect(emitCount).toBe(1);
          assertErrorOutputContract(agent, event, res.output, `deadline ${agent}/${event}`);
        });

        it("handles stdout write EPIPE cleanly without throwing or double-emitting", async () => {
          const res = await dispatchHook(coreRegistry, {
            agent,
            event,
            rawStdin: "{bad json",
            repoRoot: "/repo",
            io: {
              writeStdout() {
                throw Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
              },
              writeStderr() {
                // no-op
              },
            },
          });
          expect(res.emitted).toBe(true);
          expect(res.writeFailed).toBe(true);
          expect(res.writeError).toContain("EPIPE");
          assertErrorOutputContract(agent, event, res.output, `epipe ${agent}/${event}`);
        });
      });
    }
  }

  it("fails closed on unknown agent or unknown event", async () => {
    const unknownAgent = await dispatchHook(coreRegistry, {
      agent: "unknown-cli",
      event: "pre-bash",
      rawStdin: "{}",
      repoRoot: "/repo",
    });
    expect(unknownAgent.output.exitCode).toBe(2);
    expect(unknownAgent.output.stderr).toContain("unknown agent");

    for (const agent of ALL_AGENTS) {
      const unknownEvent = await dispatchHook(coreRegistry, {
        agent,
        event: "unknown-event",
        rawStdin: "{}",
        repoRoot: "/repo",
      });
      expect(unknownEvent.output.exitCode).toBe(0);
      const parsed = JSON.parse(unknownEvent.output.stdout) as Record<string, unknown>;
      if (agent === "agy") {
        expect(parsed["decision"]).toBe("deny");
      } else {
        const hso = parsed["hookSpecificOutput"] as Record<string, unknown>;
        expect(hso["permissionDecision"]).toBe("deny");
      }
    }

    // Direct helper check
    expect(renderUnknownRouteError("bogus", "pre-bash").exitCode).toBe(2);
    expect(renderHookErrorOutput("agy", "pre-bash", "boom").stdout).toContain('"decision":"deny"');
  });

  it("fails closed on malformed PreToolUse payloads missing tool name or required inputs (B5)", async () => {
    const malformedCases: readonly {
      readonly label: string;
      readonly agent: AgentKind;
      readonly event: "pre-bash" | "pre-edit";
      readonly payload: Record<string, unknown>;
    }[] = [
      // 1. Missing tool_name / toolCall on pre-bash
      { label: "cc-pre-bash-no-tool", agent: "cc", event: "pre-bash", payload: { cwd: "/repo" } },
      {
        label: "codex-pre-bash-no-tool",
        agent: "codex",
        event: "pre-bash",
        payload: { cwd: "/repo" },
      },
      { label: "agy-pre-bash-no-tool", agent: "agy", event: "pre-bash", payload: { cwd: "/repo" } },
      // 2. Missing tool_name / toolCall on pre-edit
      { label: "cc-pre-edit-no-tool", agent: "cc", event: "pre-edit", payload: { cwd: "/repo" } },
      {
        label: "codex-pre-edit-no-tool",
        agent: "codex",
        event: "pre-edit",
        payload: { cwd: "/repo" },
      },
      { label: "agy-pre-edit-no-tool", agent: "agy", event: "pre-edit", payload: { cwd: "/repo" } },
      // 3. Shell tool missing command
      {
        label: "cc-bash-missing-cmd",
        agent: "cc",
        event: "pre-bash",
        payload: { cwd: "/repo", tool_name: "Bash", tool_input: {} },
      },
      {
        label: "codex-bash-missing-cmd",
        agent: "codex",
        event: "pre-bash",
        payload: { cwd: "/repo", tool_name: "Bash", tool_input: {} },
      },
      {
        label: "agy-run-cmd-missing-cmdline",
        agent: "agy",
        event: "pre-bash",
        payload: { cwd: "/repo", toolCall: { id: "c1", name: "run_command", args: {} } },
      },
      // 4. Known edit tool missing file path
      {
        label: "cc-write-missing-path",
        agent: "cc",
        event: "pre-edit",
        payload: { cwd: "/repo", tool_name: "Write", tool_input: { content: "hi" } },
      },
      {
        label: "cc-edit-missing-path",
        agent: "cc",
        event: "pre-edit",
        payload: {
          cwd: "/repo",
          tool_name: "Edit",
          tool_input: { old_string: "a", new_string: "b" },
        },
      },
      {
        label: "agy-write-file-missing-path",
        agent: "agy",
        event: "pre-edit",
        payload: {
          cwd: "/repo",
          toolCall: { id: "c2", name: "write_file", args: { Content: "hi" } },
        },
      },
      {
        label: "agy-edit-file-missing-path",
        agent: "agy",
        event: "pre-edit",
        payload: { cwd: "/repo", toolCall: { id: "c3", name: "edit_file", args: { Target: "a" } } },
      },
      // 5. Codex apply_patch with empty or headerless patch command
      {
        label: "codex-apply-patch-empty",
        agent: "codex",
        event: "pre-edit",
        payload: { cwd: "/repo", tool_name: "apply_patch", tool_input: { command: "" } },
      },
      {
        label: "codex-apply-patch-missing-input",
        agent: "codex",
        event: "pre-edit",
        payload: { cwd: "/repo", tool_name: "apply_patch", tool_input: {} },
      },
    ];

    for (const c of malformedCases) {
      const res = await dispatchHook(coreRegistry, {
        agent: c.agent,
        event: c.event,
        rawStdin: JSON.stringify(c.payload),
        repoRoot: "/repo",
      });
      assertErrorOutputContract(c.agent, c.event, res.output, c.label);
    }

    // Non-target tools (e.g. agy `PreToolUse(*)` receiving `read_file`) must continue to allow
    const agyRead = await dispatchHook(coreRegistry, {
      agent: "agy",
      event: "pre-bash",
      rawStdin: JSON.stringify({
        cwd: "/repo",
        toolCall: { id: "c4", name: "read_file", args: { Path: "/repo/README.md" } },
      }),
      repoRoot: "/repo",
    });
    expect(agyRead.output.exitCode).toBe(0);
    expect(JSON.parse(agyRead.output.stdout)).toEqual({ decision: "allow" });
  });

  it("enforces output contract invariants across all outcomes for agy and codex", () => {
    const outcomes = [
      { decision: "allow" as const },
      { decision: "deny" as const, reason: "blocked", ruleId: "r1" },
      { decision: "ask" as const, reason: "confirm?", ruleId: "r2" },
      { decision: "allow-with-notice" as const, notice: "fyi", ruleId: "r3" },
      { decision: "block" as const, reason: "stop blocked", ruleId: "r4" },
      { decision: "overwrite-result" as const, overwriteResult: "orig + diag" },
    ];

    for (const outcome of outcomes) {
      // agy PreToolUse NEVER emits `{}` and NEVER emits `ask` or `force_ask`
      for (const preEv of ["pre-bash", "pre-edit"] as const) {
        const out = renderHookOutput("agy", preEv, outcome);
        expect(out.stdout.trim()).not.toBe("{}");
        const parsed = JSON.parse(out.stdout) as Record<string, unknown>;
        expect(["allow", "deny"]).toContain(parsed["decision"]);
      }

      // codex PreToolUse NEVER emits `ask` or unsupported fields
      for (const preEv of ["pre-bash", "pre-edit"] as const) {
        const out = renderHookOutput("codex", preEv, outcome);
        if (out.stdout.trim().length > 0) {
          const parsed = JSON.parse(out.stdout) as Record<string, unknown>;
          const hso = parsed["hookSpecificOutput"] as Record<string, unknown> | undefined;
          expect(hso?.["permissionDecision"]).not.toBe("ask");
          expect(parsed["continue"]).toBeUndefined();
          expect(parsed["stopReason"]).toBeUndefined();
          expect(parsed["suppressOutput"]).toBeUndefined();
        }
      }
    }

    // Verify agy PostToolUse overwriteResult & Stop continue
    expect(
      JSON.parse(
        renderHookOutput("agy", "post-tool", {
          decision: "overwrite-result",
          overwriteResult: "original\nlint: 1 error",
        }).stdout,
      ),
    ).toEqual({ overwriteResult: "original\nlint: 1 error" });

    expect(
      JSON.parse(
        renderHookOutput("agy", "stop", { decision: "block", reason: "run verify" }).stdout,
      ),
    ).toEqual({ decision: "continue", reason: "run verify" });

    expect(
      JSON.parse(
        renderHookOutput("cc", "stop", { decision: "block", reason: "run verify" }).stdout,
      ),
    ).toEqual({ decision: "block", reason: "run verify" });

    // Confirm registry keys match ALL_HOOK_EVENTS exactly
    const reg: HookRegistry = coreRegistry;
    expect(Object.keys(reg).toSorted()).toEqual([...ALL_HOOK_EVENTS].toSorted());
  });
});
