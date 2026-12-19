import { describe, expect, it } from "vitest";
import {
  createCoreHookRegistry,
  dispatchHook,
  extractApplyPatchTargets,
} from "../../src/hook/index.ts";

const begin = "*** Begin Patch";
const end = "*** End Patch";
const safe = [begin, "*** Add File: safe.txt", "+ok"];
const protectedFile = ".codex/hooks.json";

async function preTool(
  command: string,
  event: "pre-edit" | "pre-bash" = "pre-bash",
  mode: "enforce" | "advisory" = "enforce",
) {
  const { output } = await dispatchHook(createCoreHookRegistry(), {
    agent: "codex",
    event,
    config: { mode },
    repoRoot: "/repo",
    platform: "linux",
    rawStdin: JSON.stringify({
      cwd: "/repo",
      tool_name: "apply_patch",
      tool_input: { command },
    }),
  });
  return output.stdout;
}

describe("Codex 0.177.4 apply_patch", () => {
  it("denies H05's indented deletion after a safe addition on both Pre routes", async () => {
    const command = [...safe, " *** Delete File: .codex/hooks.json", end].join("\n");
    for (const event of ["pre-bash", "pre-edit"] as const) {
      const output = await preTool(command, event);
      expect(output).toContain('"permissionDecision":"deny"');
      expect(output).toContain(protectedFile);
    }
    expect(extractApplyPatchTargets(command).map((t) => t.path)).toEqual([
      "safe.txt",
      protectedFile,
    ]);
  });

  it.each(["pre-bash", "pre-edit"] as const)(
    "keeps advisory denials and notices for indented headers on %s",
    async (event) => {
      const patch = (target: string) =>
        preTool([...safe, " *** Delete File: " + target, end].join("\n"), event, "advisory");
      for (const [target, reason] of [
        [protectedFile, protectedFile],
        ["", "requires a complete patch"],
      ] as const) {
        expect(JSON.parse(await patch(target))).toMatchObject({
          hookSpecificOutput: {
            permissionDecision: "deny",
            permissionDecisionReason: expect.stringContaining(reason),
          },
        });
      }

      const notice = JSON.parse(await patch(".oxlintrc.json"));
      expect(notice.systemMessage).toContain(".oxlintrc.json");
      expect(notice.hookSpecificOutput.additionalContext).toBe(notice.systemMessage);
      expect(notice.hookSpecificOutput).not.toHaveProperty("permissionDecision");
    },
  );

  it.each([
    ["add", ["\t*** Add File: .codex/hooks.json", "+{}"]],
    ["update", ["  *** Update File: .codex/hooks.json  ", "@@", "-old", "+new"]],
    ["move", ["\u0085*** Update File: src/a", "*** Move to: .codex/hooks.json", "+new"]],
  ] as const)("checks an indented %s after deletion", async (_, lines) => {
    const command = [begin, "*** Delete File: a", ...lines, end].join("\r\n");
    const output = await preTool(command);
    expect(output).toContain('"permissionDecision":"deny"');
    expect(output).toContain(protectedFile);
  });

  it("keeps context, additions and change markers with their own file", async () => {
    const command = [
      "<<'EOF'",
      begin,
      "*** Environment ID: local",
      "  *** Add File: safe.txt",
      "+*** Delete File: .codex/hooks.json",
      "*** Update File: file with spaces",
      "@@ fn",
      " *** Delete File: .codex/hooks.json",
      "+change",
      "*** End of File",
      "",
      "@@",
      "+more",
      "  *** End Patch",
      "EOF",
    ].join("\n");
    expect(extractApplyPatchTargets(command)).toMatchObject([
      { path: "safe.txt", inserted: "*** Delete File: .codex/hooks.json", fullOverwrite: true },
      { path: "file with spaces", inserted: "change\nmore" },
    ]);
    expect(await preTool(command)).toBe("");
  });

  it.each([
    ["missing end", ["*** Update File: later", "@@", "-a"]],
    ["empty path", [" *** Delete File:  ", end]],
    ["unknown header", [" *** Replace File: later", end]],
    ["unexpected content", ["+line", "broken", end]],
    ["delete body", ["*** Delete File: later", "+line", end]],
    ["duplicate move", ["*** Update File: a", "*** Move to: b", "*** Move to: c", "-a", end]],
    ["empty chunk", ["*** Update File: a", "@@", end]],
    ["content after EOF", ["*** Update File: a", "+x", "*** End of File", "+y", end]],
    ["trailing header", [end, "*** Delete File: later"]],
  ] as const)("denies the entire patch on %s", async (_, tail) => {
    const command = [...safe, ...tail].join("\n");
    expect(await preTool(command)).toContain('"permissionDecision":"deny"');
    expect(extractApplyPatchTargets(command)).toEqual([]);
  });
});
