// Three-agent stdin payload normalization (Plan 2.4.4, G2 1.1-1.5, 3.x).
// - cc: empirically verified on Claude Code 2.1.332 (G2 report).
// - agy: empirically verified on Antigravity CLI 1.5.21 (G2 report).
// - codex: implemented from official Codex hooks documentation (codex_hooks.md);
//   pending live-machine verification once project hooks are trusted interactively (G2 6.1).
import { extractApplyPatchTargets } from "../rules/evaluate.ts";
import {
  isPreToolEvent,
  type AgentKind,
  type EditTarget,
  type HookEventKind,
  type NormalizedHookInput,
} from "../types.ts";

export class HookPayloadError extends Error {
  readonly code:
    | "EMPTY_STDIN"
    | "OVERSIZE_STDIN"
    | "INVALID_JSON"
    | "INVALID_PAYLOAD"
    | "MISSING_FIELD";

  constructor(
    code: "EMPTY_STDIN" | "OVERSIZE_STDIN" | "INVALID_JSON" | "INVALID_PAYLOAD" | "MISSING_FIELD",
    message: string,
  ) {
    super(message);
    this.name = "HookPayloadError";
    this.code = code;
  }
}

type JsonRecord = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string") out.push(item);
  }
  return out;
}

// Only Pre needs enough content to decide. Post can still mark a path dirty.
function requireText(input: JsonRecord, key: string): void {
  if (typeof input[key] !== "string") {
    throw new HookPayloadError("INVALID_PAYLOAD", `PreToolUse requires a string '${key}' field.`);
  }
}

function requireEdits(items: unknown, before: string, after: string): void {
  if (!Array.isArray(items) || items.length === 0) {
    throw new HookPayloadError("INVALID_PAYLOAD", "PreToolUse requires a nonempty edit list.");
  }
  for (const item of items) {
    if (!isRecord(item)) {
      throw new HookPayloadError("INVALID_PAYLOAD", "PreToolUse requires an object for each edit.");
    }
    requireText(item, before);
    requireText(item, after);
  }
}

function validateCcEdit(toolName: string, input: JsonRecord): void {
  switch (toolName) {
    case "Write":
      requireText(input, "content");
      break;
    case "Edit":
      requireEdits([input], "old_string", "new_string");
      break;
    case "MultiEdit":
      requireEdits(input["edits"], "old_string", "new_string");
      break;
    case "NotebookEdit":
      if (input["edit_mode"] !== "delete" || "new_source" in input)
        requireText(input, "new_source");
      break;
  }
}

function validateAgyEdit(toolName: string, args: JsonRecord): void {
  if (toolName === "write_file") requireText(args, "Content");
  if (toolName === "edit_file") {
    if ("Edits" in args) requireEdits(args["Edits"], "Target", "Replacement");
    if (!("Edits" in args) || "Target" in args || "Replacement" in args) {
      requireEdits([args], "Target", "Replacement");
    }
  }
}

function extractCcEditTargets(toolName: string, toolInput: JsonRecord): EditTarget[] {
  if (toolName === "Edit") {
    const filePath = asString(toolInput["file_path"]);
    if (!filePath) return [];
    const oldStr = asString(toolInput["old_string"]) ?? "";
    const newStr = asString(toolInput["new_string"]) ?? "";
    return [
      {
        path: filePath,
        inserted: newStr,
        contentHint: `${oldStr}\n${newStr}`,
        fullOverwrite: false,
      },
    ];
  }
  if (toolName === "Write") {
    const filePath = asString(toolInput["file_path"]);
    if (!filePath) return [];
    const content = asString(toolInput["content"]) ?? "";
    return [{ path: filePath, contentHint: content, fullOverwrite: true }];
  }
  if (toolName === "MultiEdit") {
    // Legacy Claude Code tool: one file, several old/new string pairs.
    const filePath = asString(toolInput["file_path"]);
    if (!filePath) return [];
    const snippets: string[] = [];
    const inserted: string[] = [];
    const edits = toolInput["edits"];
    if (Array.isArray(edits)) {
      for (const item of edits) {
        if (!isRecord(item)) continue;
        inserted.push(asString(item["new_string"]) ?? "");
        snippets.push(asString(item["old_string"]) ?? "", asString(item["new_string"]) ?? "");
      }
    }
    return [
      {
        path: filePath,
        inserted: inserted.join("\n"),
        contentHint: snippets.join("\n"),
        fullOverwrite: false,
      },
    ];
  }
  if (toolName === "NotebookEdit") {
    const nbPath = asString(toolInput["notebook_path"]) ?? asString(toolInput["file_path"]);
    if (!nbPath) return [];
    const source = asString(toolInput["new_source"]) ?? "";
    return [{ path: nbPath, contentHint: source, fullOverwrite: false }];
  }
  return [];
}

function extractAgyEditTargets(toolName: string, args: JsonRecord): EditTarget[] {
  if (toolName === "write_file") {
    const filePath = asString(args["Path"]);
    if (!filePath) return [];
    const content = asString(args["Content"]) ?? "";
    const isAppend = args["Append"] === true;
    return [{ path: filePath, contentHint: content, fullOverwrite: !isAppend }];
  }
  if (toolName === "edit_file") {
    const filePath = asString(args["Path"]);
    if (!filePath) return [];
    const snippets: string[] = [];
    const inserted: string[] = [];
    const target = asString(args["Target"]);
    const replacement = asString(args["Replacement"]);
    if (target) snippets.push(target);
    if (replacement) {
      snippets.push(replacement);
      inserted.push(replacement);
    }
    const edits = args["Edits"];
    if (Array.isArray(edits)) {
      for (const item of edits) {
        if (!isRecord(item)) continue;
        const t = asString(item["Target"]);
        const r = asString(item["Replacement"]);
        if (t) snippets.push(t);
        if (r) {
          snippets.push(r);
          inserted.push(r);
        }
      }
    }
    return [
      {
        path: filePath,
        inserted: inserted.join("\n"),
        contentHint: snippets.join("\n"),
        fullOverwrite: false,
      },
    ];
  }
  return [];
}

function extractCcOrCodexToolResult(rawResponse: unknown): string | null {
  if (typeof rawResponse === "string") return rawResponse;
  if (isRecord(rawResponse)) {
    const stdout = asString(rawResponse["stdout"]);
    if (stdout !== null) return stdout;
  }
  return null;
}

const CC_EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const CODEX_EDIT_TOOLS = new Set(["apply_patch", "Edit", "Write", "MultiEdit"]);
const AGY_EDIT_TOOLS = new Set(["write_file", "edit_file"]);

export function isTrackedTool({ agent, toolName }: NormalizedHookInput): boolean {
  if (!toolName) return false;
  if (agent === "agy") return toolName === "run_command" || AGY_EDIT_TOOLS.has(toolName);
  return toolName === "Bash" || (agent === "cc" ? CC_EDIT_TOOLS : CODEX_EDIT_TOOLS).has(toolName);
}

function buildCcOrCodexInput(
  agent: "cc" | "codex",
  event: HookEventKind,
  payload: JsonRecord,
  {
    cwd,
    toolName,
    command,
    editTargets,
  }: Pick<NormalizedHookInput, "cwd" | "toolName" | "command" | "editTargets">,
): NormalizedHookInput {
  const stopRoundKey = agent === "cc" ? "prompt_id" : "turn_id";
  return {
    agent,
    event,
    rawEventName: asString(payload["hook_event_name"]) ?? event,
    sessionId: asString(payload["session_id"]),
    cwd,
    toolName,
    toolUseId: asString(payload["tool_use_id"]),
    command,
    editTargets,
    toolResult: extractCcOrCodexToolResult(payload["tool_response"]),
    toolError: null,
    stopHookActive: asBoolean(payload["stop_hook_active"]) ?? false,
    stopRound: event === "stop" ? asString(payload[stopRoundKey]) : null,
    terminationReason: null,
    fullyIdle: null,
    executionNum: null,
    invocationNum: null,
    permissionMode: asString(payload["permission_mode"]),
    workspacePaths: [],
  };
}

function normalizeCcPayload(event: HookEventKind, payload: JsonRecord): NormalizedHookInput {
  const cwd = asString(payload["cwd"]);
  if (!cwd && isPreToolEvent(event)) {
    throw new HookPayloadError("MISSING_FIELD", "Claude Code PreToolUse payload is missing 'cwd'.");
  }

  const toolName = asString(payload["tool_name"]);
  if (isPreToolEvent(event) && !toolName?.trim()) {
    throw new HookPayloadError(
      "MISSING_FIELD",
      "Claude Code PreToolUse payload is missing 'tool_name'.",
    );
  }

  const toolInput = isRecord(payload["tool_input"]) ? payload["tool_input"] : null;
  let command: string | null = null;
  let editTargets: EditTarget[] = [];

  if (toolName === "Bash" && toolInput) {
    command = asString(toolInput["command"]);
  } else if (toolName && toolInput) {
    if (isPreToolEvent(event) && CC_EDIT_TOOLS.has(toolName)) validateCcEdit(toolName, toolInput);
    editTargets = extractCcEditTargets(toolName, toolInput);
  }

  if (isPreToolEvent(event) && toolName === "Bash" && !command?.trim()) {
    throw new HookPayloadError(
      "MISSING_FIELD",
      "Claude Code PreToolUse(Bash) payload is missing 'tool_input.command'.",
    );
  }

  if (
    isPreToolEvent(event) &&
    toolName !== null &&
    CC_EDIT_TOOLS.has(toolName) &&
    (editTargets.length === 0 || editTargets.some(({ path }) => !path.trim()))
  ) {
    throw new HookPayloadError(
      "MISSING_FIELD",
      `Claude Code PreToolUse(${toolName}) payload is missing a target file path.`,
    );
  }

  return buildCcOrCodexInput("cc", event, payload, {
    cwd: cwd ?? "",
    toolName,
    command,
    editTargets,
  });
}

/**
 * Normalize Codex hook payload per official `codex_hooks.md`.
 * Status: pending live-machine verification (G2 Codex hook trust requires interactive TUI).
 */
function normalizeCodexPayload(event: HookEventKind, payload: JsonRecord): NormalizedHookInput {
  const cwd = asString(payload["cwd"]);
  if (!cwd && isPreToolEvent(event)) {
    throw new HookPayloadError("MISSING_FIELD", "Codex PreToolUse payload is missing 'cwd'.");
  }

  const toolName = asString(payload["tool_name"]);
  if (isPreToolEvent(event) && !toolName?.trim()) {
    throw new HookPayloadError("MISSING_FIELD", "Codex PreToolUse payload is missing 'tool_name'.");
  }

  const toolInput = isRecord(payload["tool_input"]) ? payload["tool_input"] : null;
  let command: string | null = null;
  let editTargets: EditTarget[] = [];

  if (toolName === "Bash" && toolInput) {
    command = asString(toolInput["command"]);
  } else if (toolName === "apply_patch" && toolInput) {
    if (isPreToolEvent(event)) requireText(toolInput, "command");
    const patchCmd = asString(toolInput["command"]);
    if (patchCmd !== null) {
      editTargets = extractApplyPatchTargets(patchCmd);
      if (isPreToolEvent(event) && editTargets.length === 0) {
        throw new HookPayloadError(
          "INVALID_PAYLOAD",
          "Codex apply_patch requires a complete patch with at least one target file",
        );
      }
    } else if (event === "post-tool") {
      const filePath = asString(toolInput["file_path"]);
      if (filePath) editTargets = [{ path: filePath }];
    }
  } else if (toolName && toolInput && CODEX_EDIT_TOOLS.has(toolName)) {
    if (isPreToolEvent(event)) validateCcEdit(toolName, toolInput);
    editTargets = extractCcEditTargets(toolName, toolInput);
  }

  if (isPreToolEvent(event) && toolName === "Bash" && !command?.trim()) {
    throw new HookPayloadError(
      "MISSING_FIELD",
      "Codex PreToolUse(Bash) payload is missing 'tool_input.command'.",
    );
  }

  if (
    isPreToolEvent(event) &&
    toolName !== null &&
    // A Claude-only edit name cannot supply a valid Codex target.
    (CODEX_EDIT_TOOLS.has(toolName) || CC_EDIT_TOOLS.has(toolName)) &&
    (editTargets.length === 0 || editTargets.some(({ path }) => !path.trim()))
  ) {
    throw new HookPayloadError(
      "MISSING_FIELD",
      `Codex PreToolUse(${toolName}) payload is missing a target file path or patch header.`,
    );
  }

  const remote = payload["tool_target_is_remote"];
  if (remote != null && typeof remote !== "boolean") {
    throw new HookPayloadError(
      "INVALID_PAYLOAD",
      "Codex 'tool_target_is_remote' must be a boolean or null.",
    );
  }
  return {
    ...buildCcOrCodexInput("codex", event, payload, {
      cwd: cwd ?? "",
      toolName,
      command,
      editTargets,
    }),
    ...(remote != null ? { toolTargetIsRemote: remote } : {}),
  };
}

function normalizeAgyPayload(event: HookEventKind, payload: JsonRecord): NormalizedHookInput {
  const cwd = asString(payload["cwd"]);
  if (!cwd && isPreToolEvent(event)) {
    throw new HookPayloadError("MISSING_FIELD", "Antigravity PreToolUse payload is missing 'cwd'.");
  }

  const toolCall = isRecord(payload["toolCall"]) ? payload["toolCall"] : null;
  const toolName = toolCall ? asString(toolCall["name"]) : null;
  if (isPreToolEvent(event) && !toolName?.trim()) {
    throw new HookPayloadError(
      "MISSING_FIELD",
      "Antigravity PreToolUse payload is missing 'toolCall.name'.",
    );
  }

  const toolUseId = toolCall ? asString(toolCall["id"]) : null;
  const toolArgs = toolCall && isRecord(toolCall["args"]) ? toolCall["args"] : null;

  let command: string | null = null;
  let editTargets: EditTarget[] = [];

  if (toolName === "run_command" && toolArgs) {
    command = asString(toolArgs["CommandLine"]);
  } else if (toolName && toolArgs) {
    if (isPreToolEvent(event)) validateAgyEdit(toolName, toolArgs);
    editTargets = extractAgyEditTargets(toolName, toolArgs);
  }

  if (isPreToolEvent(event) && toolName === "run_command" && !command?.trim()) {
    throw new HookPayloadError(
      "MISSING_FIELD",
      "Antigravity PreToolUse(run_command) payload is missing 'toolCall.args.CommandLine'.",
    );
  }

  if (
    isPreToolEvent(event) &&
    toolName !== null &&
    AGY_EDIT_TOOLS.has(toolName) &&
    (editTargets.length === 0 || editTargets.some(({ path }) => !path.trim()))
  ) {
    throw new HookPayloadError(
      "MISSING_FIELD",
      `Antigravity PreToolUse(${toolName}) payload is missing 'toolCall.args.Path'.`,
    );
  }

  // G2 1.4: agy's `continuationActive` stays `false` on continuation; use `executionNum > 0`.
  const executionNum = asNumber(payload["executionNum"]);

  return {
    agent: "agy",
    event,
    rawEventName: asString(payload["hookEventName"]) ?? event,
    sessionId: asString(payload["conversationId"]),
    cwd: cwd ?? "",
    toolName,
    toolUseId,
    command,
    editTargets,
    toolResult: asString(payload["result"]),
    toolError: asString(payload["error"]),
    stopHookActive: (executionNum ?? 0) > 0,
    stopRound: event === "stop" ? asString(payload["lastUserInput"]) : null,
    terminationReason: asString(payload["terminationReason"]),
    fullyIdle: asBoolean(payload["fullyIdle"]),
    executionNum,
    invocationNum: asNumber(payload["invocationNum"]),
    permissionMode: null,
    workspacePaths: asStringArray(payload["workspacePaths"]),
  };
}

export function normalizeHookPayload(
  agent: AgentKind,
  event: HookEventKind,
  rawPayload: unknown,
): NormalizedHookInput {
  if (!isRecord(rawPayload)) {
    throw new HookPayloadError("INVALID_PAYLOAD", "Hook stdin payload must be a JSON object.");
  }

  switch (agent) {
    case "cc":
      return normalizeCcPayload(event, rawPayload);
    case "codex":
      return normalizeCodexPayload(event, rawPayload);
    case "agy":
      return normalizeAgyPayload(event, rawPayload);
  }
}
