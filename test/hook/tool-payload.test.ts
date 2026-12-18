import { expect, it, vi } from "vitest";
import { evaluatePreToolCall } from "../../src/hook/define.ts";
import { HookPayloadError, normalizeHookPayload, type AgentKind } from "../../src/hook/index.ts";

const cwd = "/repo";
const file_path = " file ";
const pair = { old_string: "old", new_string: "" };
const agyPair = { Target: "old", Replacement: "" };

function payload(agent: AgentKind, name: string, args: unknown) {
  return agent === "agy"
    ? { cwd, toolCall: { name, args } }
    : { cwd, tool_name: name, tool_input: args };
}

it.each([
  ["cc", "Write", { file_path, body: "private" }],
  ["cc", "Write", { file_path, content: null }],
  ["cc", "Edit", { file_path, new_string: ["private"] }],
  ["cc", "Edit", { file_path, old_string: "old" }],
  ["cc", "Edit", { file_path, old_string: null, new_string: "" }],
  ["cc", "MultiEdit", { file_path, edits: [] }],
  ["cc", "MultiEdit", { file_path, edits: [pair, null] }],
  ["cc", "MultiEdit", { file_path, edits: [pair, { old_string: "old" }] }],
  ["cc", "NotebookEdit", { notebook_path: file_path }],
  ["cc", "NotebookEdit", { file_path, new_source: false }],
  ["codex", "apply_patch", { file_path, patch: "private" }],
  ["codex", "apply_patch", { file_path, command: ["private"] }],
  ["codex", "apply_patch", { file_path }],
  ["codex", "Write", { file_path }],
  ["agy", "write_file", { Path: file_path, content: "private" }],
  ["agy", "write_file", { Path: file_path, Content: 42 }],
  ["agy", "edit_file", { Path: file_path, Target: "old" }],
  ["agy", "edit_file", { Path: file_path, Edits: [{ Replacement: ["private"] }] }],
  ["agy", "edit_file", { Path: file_path, Edits: [agyPair, {}] }],
  ["agy", "edit_file", { Path: file_path, Edits: [agyPair, "bad"] }],
  ["agy", "edit_file", { Path: file_path, Edits: [] }],
  ["agy", "edit_file", { Path: file_path, ...agyPair, Edits: false }],
  ["agy", "edit_file", { Path: file_path, Replacement: null, Edits: [agyPair] }],
  ["cc", "Write", { file_path: "  ", content: "" }],
  ["agy", "write_file", { Path: "  ", Content: "" }],
] as const)("H10 rejects malformed %s %s input %j on both Pre routes", (agent, name, args) => {
  for (const event of ["pre-bash", "pre-edit"] as const) {
    const normalize = () => normalizeHookPayload(agent, event, payload(agent, name, args));
    expect(normalize).toThrow(HookPayloadError);
    expect(normalize).not.toThrow(/private/);
  }
});

it.each(["cc", "agy", "codex"] as const)(
  "H10 checks names and commands only for Pre on %s",
  (agent) => {
    const shell = agent === "agy" ? "run_command" : "Bash";
    for (const blank of ["", " \t"]) {
      const args = { command: blank, CommandLine: blank };
      for (const name of [blank, shell]) {
        expect(() => normalizeHookPayload(agent, "pre-edit", payload(agent, name, args))).toThrow(
          HookPayloadError,
        );
      }
      expect(
        normalizeHookPayload(agent, "pre-bash", payload(agent, "FutureTool", args)).command,
      ).toBeNull();
    }
  },
);

it.each([
  ["cc", "Write", { file_path, content: "", extra: 1 }],
  ["cc", "Edit", { file_path, ...pair }],
  ["cc", "MultiEdit", { file_path, edits: [pair] }],
  ["cc", "NotebookEdit", { notebook_path: file_path, new_source: "" }],
  ["cc", "NotebookEdit", { file_path, edit_mode: "delete" }],
  ["agy", "write_file", { Path: file_path, Content: "" }],
  ["agy", "edit_file", { Path: file_path, ...agyPair }],
  ["agy", "edit_file", { Path: file_path, Edits: [agyPair] }],
] as const)("H10 preserves the path and empty content for %s %s %j", (agent, name, args) => {
  const [target] = normalizeHookPayload(agent, "pre-edit", payload(agent, name, args)).editTargets;
  expect(target?.path).toBe(file_path);
  expect(target?.inserted ?? target?.contentHint).toBe("");
});

it("rejects NotebookEdit on both Codex Pre routes and never extracts a Codex notebook target", () => {
  const notebook = payload("codex", "NotebookEdit", { notebook_path: "a.ipynb" });
  for (const event of ["pre-bash", "pre-edit"] as const) {
    expect(() => normalizeHookPayload("codex", event, notebook)).toThrow(
      expect.objectContaining({ code: "MISSING_FIELD" }),
    );
  }
  expect(normalizeHookPayload("codex", "post-tool", notebook).editTargets).toEqual([]);
});

const patch = (args: unknown) => payload("codex", "apply_patch", args);

it("H10 accepts a complete empty-line patch and keeps the Post path fallback", () => {
  const command = "*** Begin Patch\n*** Add File: file\n+\n*** End Patch";
  expect(normalizeHookPayload("codex", "pre-bash", patch({ command })).editTargets).toMatchObject([
    { path: "file", inserted: "" },
  ]);
  expect(normalizeHookPayload("codex", "post-tool", patch({ file_path })).editTargets).toEqual([
    { path: file_path },
  ]);
});

function codex(command: string, remote: unknown) {
  return normalizeHookPayload("codex", "pre-bash", {
    ...payload("codex", "Bash", { command }),
    tool_target_is_remote: remote,
  });
}

it("H11 rejects malformed remote flags", () => {
  for (const flag of ["true", 0, {}, []])
    expect(() => codex("git status", flag)).toThrow(HookPayloadError);
});

it.each([
  ["git status", "allow"],
  ["git push", "deny"],
  ["git push --no-follow-tags origin", "deny"],
  ["git push --no-follow-tags origin HEAD", "deny"],
  ["git push --no-follow-tags origin @", "deny"],
  ['git push --no-follow-tags origin "$SRC:HEAD"', "deny"],
  ['git push --no-follow-tags origin "$DST"', "deny"],
  ['git push --no-follow-tags origin tag "$TAG"', "deny"],
  ["git push --delete origin main", "deny"],
  ["git push --delete origin topic", "deny"],
  ["git push --no-follow-tags --delete origin topic", "allow"],
  ["git push --no-follow-tags origin topic:HEAD", "deny"],
  ["git push --no-follow-tags origin topic:refs/heads/topic HEAD", "deny"],
  ["git push origin HEAD:refs/heads/topic", "deny"],
  ['git push "$REMOTE" HEAD:topic', "deny"],
  ["git push --no-follow-tags origin HEAD:refs/heads/topic", "allow"],
  ["git push --no-follow-tags origin HEAD:main", "deny"],
  ["git push --no-follow-tags origin HEAD:refs/tags/v1", "deny"],
  ["git push --no-follow-tags -f origin HEAD:pilot/x", "deny"],
  ["git push --no-follow-tags -f origin HEAD:topic", "allow-with-notice"],
] as const)("H11 evaluates remote %s without consulting host push state", (command, expected) => {
  const resolvePushTargets = vi.fn<() => { dstBranch: string }[]>(() => [{ dstBranch: "feature" }]);
  const resolveFollowedTags = vi.fn<() => never[]>(() => []);
  const outcome = evaluatePreToolCall(codex(command, true), {
    event: "pre-bash",
    agent: "codex",
    repoRoot: cwd,
    resolvePushTargets,
    resolveFollowedTags,
    config: { mode: "advisory" },
  });
  expect(resolvePushTargets).not.toHaveBeenCalled();
  expect(resolveFollowedTags).not.toHaveBeenCalled();
  expect(outcome.decision).toBe(expected);
});
