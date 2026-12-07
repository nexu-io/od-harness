import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  claudeSandbox,
  CODEX_CONFIG,
  codexConfig,
  codexPaths,
  sandboxPatterns,
} from "../../src/cli/agent-sandbox.ts";
import { readHarnessHooks } from "../../src/cli/config.ts";
import { runInit } from "../../src/cli/init.ts";
import { D_CLASS_PATTERNS } from "../../src/hook/paths.ts";
import { sandboxTempDirectories, stateDirectory } from "../../src/hook/runtime/state.ts";
import { createRepo, type TempRepo } from "./repo.ts";

const SKILLS = ["od-feature-intake", "od-pre-pr-review"];
const FILE = ".claude/settings.json";

describe("sandbox paths", () => {
  it("derives the sandbox paths from the D-class patterns without Git metadata", () => {
    expect(sandboxPatterns()).toEqual(
      D_CLASS_PATTERNS.filter((pattern) => pattern !== ".git" && !pattern.startsWith(".git/")),
    );
    expect(sandboxPatterns()).toContain("oxlint-suppressions.json");
    expect(sandboxPatterns().some((pattern) => pattern.startsWith(".git"))).toBe(false);
  });

  it("gives Codex only exact paths and folder paths, with skills expanded", () => {
    const paths = codexPaths(SKILLS);
    expect(paths).toContain("oxlint-suppressions.json");
    expect(paths).toContain(".agents/skills/od-pre-pr-review/**");
    expect(paths).toContain(".claude/skills/od-feature-intake/**");
    expect(paths).toContain("node_modules/@opendesignai/harness/**");
    expect(paths).not.toContain("node_modules/@opendesignai/harness");
    for (const entry of paths) {
      expect(entry.replace(/\/\*\*$/, ""), entry).not.toMatch(/[*?[\]{}]/);
    }
    expect(paths.some((entry) => entry.startsWith(".agents/rules/"))).toBe(false);
  });
});

describe("Claude Code sandbox settings", () => {
  it("adds the protected paths and keeps the user's sandbox settings", () => {
    const merged = claudeSandbox(
      {
        excludedCommands: ["docker"],
        filesystem: { denyWrite: ["./secrets"], allowWrite: ["/x"] },
      },
      true,
      FILE,
    );
    expect(merged).toMatchObject({
      enabled: true,
      allowUnsandboxedCommands: false,
      excludedCommands: ["docker"],
      filesystem: { allowWrite: ["/x"] },
    });
    const deny = (merged?.["filesystem"] as { denyWrite: string[] } | undefined)?.denyWrite ?? [];
    expect(deny[0]).toBe("./secrets");
    expect(deny).toContain("./oxlint-suppressions.json");
    expect(deny).toContain("./**/node_modules/@opendesignai/harness/**");
    expect(new Set(deny).size).toBe(deny.length);
    expect(claudeSandbox(merged, true, FILE)).toEqual(merged);
  });

  it("removes only what init added when the option is turned off", () => {
    expect(claudeSandbox(claudeSandbox(undefined, true, FILE), false, FILE)).toBeUndefined();
    const user = { enabled: true, filesystem: { denyWrite: ["./secrets"] } };
    expect(claudeSandbox(claudeSandbox(user, true, FILE), false, FILE)).toEqual({
      filesystem: { denyWrite: ["./secrets"] },
    });
    expect(claudeSandbox(user, false, FILE)).toEqual(user);
    expect(claudeSandbox(undefined, false, FILE)).toBeUndefined();
  });

  it("rejects malformed sandbox settings", () => {
    expect(() => claudeSandbox([], true, FILE)).toThrow("sandbox must be an object");
    expect(() => claudeSandbox({ filesystem: { denyWrite: [1] } }, true, FILE)).toThrow(
      "denyWrite must be an array of strings",
    );
  });
});

describe("Codex sandbox profile", () => {
  it("puts the managed block before the user's tables and removes it again", () => {
    const user = '[mcp_servers.docs]\ncommand = "docs"\n';
    const enabled = codexConfig(user, true, SKILLS) ?? "";
    expect(enabled.startsWith("# od-harness:begin sandbox\ndefault_permissions = ")).toBe(true);
    expect(enabled).toContain(
      'permissions.od-harness.filesystem.":workspace_roots"."oxlint-suppressions.json" = "read"',
    );
    expect(enabled.endsWith(`\n\n${user}`)).toBe(true);
    expect(enabled.split("\n").filter((line) => line.startsWith("["))).toEqual([
      "[mcp_servers.docs]",
    ]);
    expect(codexConfig(enabled, true, SKILLS)).toBe(enabled);
    expect(codexConfig(enabled, false, SKILLS)).toBe(user);
    expect(codexConfig(codexConfig(undefined, true, SKILLS), false, SKILLS)).toBeUndefined();
    expect(codexConfig(undefined, false, SKILLS)).toBeUndefined();
    expect(codexConfig(user, false, SKILLS)).toBe(user);
  });

  it("keeps CRLF line endings and rejects a broken block", () => {
    const enabled = codexConfig("x = 1\r\n", true, SKILLS) ?? "";
    expect(enabled.includes("\n") && !/[^\r]\n/.test(enabled)).toBe(true);
    expect(() => codexConfig("# od-harness:begin sandbox\nx = 1\n", true, SKILLS)).toThrow(
      "unmatched od-harness sandbox block",
    );
  });
});

describe("init with hooks.sandbox", () => {
  let repo: TempRepo;

  beforeEach(() => {
    repo = createRepo();
    repo.write("package.json", JSON.stringify({ name: "fixture", private: true }));
  });

  afterEach(() => repo.cleanup());

  const read = (file: string) => readFileSync(path.join(repo.dir, file), "utf8");

  it("writes and removes the sandbox configuration with the option", () => {
    repo.write(".harness/config.json", JSON.stringify({ hooks: { sandbox: true } }));
    expect(runInit(repo.dir, false).notes).toContain(`Wrote ${CODEX_CONFIG}`);
    const settings = JSON.parse(read(".claude/settings.json")) as Record<string, unknown>;
    expect(settings["sandbox"]).toMatchObject({ enabled: true, allowUnsandboxedCommands: false });
    // Claude Code applies Edit denials to sandboxed commands, which would stop Git itself.
    const deny = (settings["permissions"] as { deny: string[] }).deny;
    expect(deny.filter((rule) => rule.startsWith("Edit(/.git"))).toEqual([]);
    expect(deny).toContain("Edit(/.harness/size-baseline.json)");
    expect(read(CODEX_CONFIG)).toContain('default_permissions = "od-harness"');
    expect(runInit(repo.dir, false).notes).toEqual([]);

    repo.write(".harness/config.json", JSON.stringify({ hooks: { sandbox: false } }));
    expect(runInit(repo.dir, true).errors).toContain(
      `${CODEX_CONFIG} is no longer generated. Run od-harness init.`,
    );
    expect(runInit(repo.dir, false).notes).toEqual([
      "Wrote .claude/settings.json",
      `Removed ${CODEX_CONFIG}`,
    ]);
    const restored = JSON.parse(read(".claude/settings.json")) as Record<string, unknown>;
    expect(restored).not.toHaveProperty("sandbox");
    expect(restored["permissions"]).toMatchObject({
      deny: expect.arrayContaining(["Edit(/.git/**)", "Edit(/.git)"]),
    });
    expect(runInit(repo.dir, false).notes).toEqual([]);
  });

  it("leaves a user's Codex config alone while the option is off", () => {
    repo.write(CODEX_CONFIG, 'model = "x"\n');
    runInit(repo.dir, false);
    expect(read(CODEX_CONFIG)).toBe('model = "x"\n');
  });

  it("rejects a non-boolean option", () => {
    repo.write(".harness/config.json", JSON.stringify({ hooks: { sandbox: "yes" } }));
    expect(() => readHarnessHooks(repo.dir)).toThrow("hooks.sandbox must be a boolean");
  });
});

describe.skipIf(process.platform === "win32")("sandbox temporary directories", () => {
  let temp: string;

  beforeEach(() => {
    temp = mkdtempSync(path.join(tmpdir(), "od-harness-sandbox-tmp-"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(temp, { recursive: true, force: true });
  });

  it("lists Claude Code's sandbox TMPDIR and resolves a private state directory there", () => {
    const uid = process.getuid?.() ?? 0;
    vi.stubEnv("CLAUDE_CODE_TMPDIR", temp);
    expect(sandboxTempDirectories()).toEqual([
      `/tmp/claude-${uid}`,
      temp,
      path.join(temp, `claude-${uid}`),
    ]);
    const dir = stateDirectory(true, temp);
    expect(dir.endsWith(`od-harness-${uid}`)).toBe(true);
    mkdirSync(path.join(temp, "other"));
    writeFileSync(path.join(dir, "probe"), "");
    expect(stateDirectory(false, temp)).toBe(dir);
  });
});
