import { describe, expect, it } from "vitest";
import {
  D_CLASS_PATTERNS,
  G_CLASS_PATTERNS,
  MANAGED_BLOCK_BEGIN_MARKER,
  MANAGED_BLOCK_END_MARKER,
  PROTECTED_LITERAL_FRAGMENTS,
  classifyProtectedPath,
  detectsManagedBlockTouch,
  evaluateEditTool,
  evaluateShellCommand,
  findProtectedLiteralMention,
  isAbsolutePath,
  isCaseInsensitivePlatform,
  joinPaths,
  matchGlob,
  normalizePath,
  pathBasename,
  resolveRepoRelative,
} from "../../src/hook/index.ts";
import type { HookEvalContext } from "../../src/hook/types.ts";

describe("hook path utilities and protected-file classification", () => {
  it("normalizes POSIX and Windows paths cleanly without I/O", () => {
    expect(normalizePath("./a/b/../c")).toBe("a/c");
    expect(normalizePath("C:\\repo\\sub\\..\\.oxlintrc.json")).toBe("c:/repo/.oxlintrc.json");
    expect(normalizePath("/private/tmp/repo//sub/deep/../..")).toBe("/private/tmp/repo");
    expect(normalizePath("")).toBe(".");
    expect(isAbsolutePath("/private/tmp/repo")).toBe(true);
    expect(isAbsolutePath("C:\\repo")).toBe(true);
    expect(isAbsolutePath("sub/file.ts")).toBe(false);
    expect(joinPaths("/repo/sub", "../.oxlintrc.json")).toBe("/repo/.oxlintrc.json");
    expect(pathBasename("/repo/.harness/size-baseline.json")).toBe("size-baseline.json");
    expect(isCaseInsensitivePlatform("darwin")).toBe(true);
    expect(isCaseInsensitivePlatform("win32")).toBe(true);
    expect(isCaseInsensitivePlatform("linux")).toBe(false);
  });

  it("resolves repo-relative paths including case-insensitive macOS/Windows and out-of-repo", () => {
    const inside = resolveRepoRelative("../.OXLINTRC.JSON", "/repo/sub", "/repo", true);
    expect(inside.outsideRepo).toBe(false);
    expect(inside.relPath).toBe(".OXLINTRC.JSON");

    const win = resolveRepoRelative("C:\\Repo\\.harness\\config.json", "c:/repo", "c:/repo", true);
    expect(win.outsideRepo).toBe(false);
    expect(win.relPath).toBe(".harness/config.json");

    const outside = resolveRepoRelative("/tmp/other.txt", "/repo", "/repo", false);
    expect(outside.outsideRepo).toBe(true);
    expect(outside.relPath).toBeNull();
  });

  it("matches globs with *, **, and ?", () => {
    expect(
      matchGlob(".agents/skills/od-pre-pr-review/SKILL.md", ".agents/skills/od-*/**", false),
    ).toBe(true);
    expect(matchGlob(".agents/rules/od-harness.md", ".agents/rules/od-*.md", false)).toBe(true);
    expect(matchGlob(".agents/rules/custom.md", ".agents/rules/od-*.md", false)).toBe(false);
    expect(matchGlob(".OXLINTRC.JSON", ".oxlintrc.json", true)).toBe(true);
    expect(matchGlob(".OXLINTRC.JSON", ".oxlintrc.json", false)).toBe(false);
    expect(matchGlob("a/b/c.ts", "a/?/c.ts", false)).toBe(true);
  });

  it("classifies D-class and G-class files accurately including harness node_modules and config additions", () => {
    expect(D_CLASS_PATTERNS.length).toBeGreaterThan(10);
    expect(G_CLASS_PATTERNS.length).toBeGreaterThan(15);
    expect(PROTECTED_LITERAL_FRAGMENTS.length).toBeGreaterThan(15);

    for (const dPath of [
      "oxlint-suppressions.json",
      ".harness/size-baseline.json",
      ".codex/hooks.json",
      ".codex/rules/od-harness.rules",
      ".agents/hooks.json",
      ".agents/rules/od-harness.md",
      ".agents/skills/od-pre-pr-review/SKILL.md",
      ".claude/skills/od-feature-intake/SKILL.md",
      ".git/config",
      ".git/hooks/pre-push",
      "node_modules/@opendesignai/harness/dist/hook.mjs",
      "packages/app/node_modules/@opendesignai/harness/package.json",
    ]) {
      expect(classifyProtectedPath(dPath).kind, dPath).toBe("D");
    }

    for (const gPath of [
      ".oxlintrc.json",
      ".harness/config.json",
      "knip.json",
      "knip.config.ts",
      ".github/workflows/ci.yml",
      "package.json",
      "pnpm-lock.yaml",
      "package-lock.json",
      "pnpm-workspace.yaml",
      ".gitattributes",
      ".claude/settings.json",
      ".claude/settings.local.json",
      ".codex/config.toml",
      ".harness/sandbox.generated.json",
      ".agents/plugins/marketplace.json",
    ]) {
      expect(classifyProtectedPath(gPath).kind, gPath).toBe("G");
    }

    // AGENTS.md depends on managed-block touch
    expect(classifyProtectedPath("AGENTS.md", undefined, { touchesManagedBlock: true }).kind).toBe(
      "G",
    );
    expect(classifyProtectedPath("AGENTS.md", undefined, { touchesManagedBlock: false }).kind).toBe(
      "none",
    );

    // Case-insensitive match on darwin/win32
    expect(classifyProtectedPath(".OXLINTRC.JSON", undefined, { caseInsensitive: true }).kind).toBe(
      "G",
    );
    expect(
      classifyProtectedPath("OXLINT-SUPPRESSIONS.JSON", undefined, { caseInsensitive: true }).kind,
    ).toBe("D");

    // Repository custom gateFiles and denyFiles
    const cfg = { gateFiles: ["scripts/check-*.ts"], denyFiles: ["security/lock.json"] };
    expect(classifyProtectedPath("scripts/check-gates.ts", cfg).kind).toBe("G");
    expect(classifyProtectedPath("security/lock.json", cfg).kind).toBe("D");

    // Normal source file
    expect(classifyProtectedPath("src/index.ts", cfg).kind).toBe("none");
  });

  it("detects managed-block touches and literal protected mentions", () => {
    expect(detectsManagedBlockTouch(`<!-- ${MANAGED_BLOCK_BEGIN_MARKER} v0.3 -->`, false)).toBe(
      true,
    );
    expect(detectsManagedBlockTouch(`<!-- ${MANAGED_BLOCK_END_MARKER} -->`, false)).toBe(true);
    expect(detectsManagedBlockTouch("normal docs line", false)).toBe(false);
    expect(detectsManagedBlockTouch("normal docs line", true)).toBe(true);
    expect(detectsManagedBlockTouch("anything", true, false)).toBe(false);

    expect(findProtectedLiteralMention("fs.writeFileSync('oxlint-suppressions.json', '{}')")).toBe(
      "oxlint-suppressions.json",
    );
    expect(findProtectedLiteralMention("console.log('hello world')")).toBeNull();
  });

  const context: HookEvalContext = {
    agent: "cc",
    cwd: "/repo",
    repoRoot: "/repo",
    platform: "linux",
    config: { denyFiles: ["policies/*.json"], gateFiles: ["scripts/check.ts"] },
  };

  it.each([
    ["oxlint-suppressions.json", "deny", "`od-harness baseline move <from> <to>`"],
    [".harness/size-baseline.json", "deny", "base commit's size budget, run `git mv`"],
    [".codex/hooks.json", "deny", "`od-harness init`"],
    [".codex/rules/od-harness.rules", "deny", "regenerate the managed Codex rules"],
    [".agents/hooks.json", "deny", "`od-harness init`"],
    [".agents/rules/od-example.md", "deny", "owner to update the protected agent rules"],
    [".agents/skills/od-example/SKILL.md", "deny", "refresh the managed skills"],
    [".claude/skills/od-example/SKILL.md", "deny", "refresh the managed skills"],
    [".git/config", "deny", "Use the supported Git command"],
    ["node_modules/@opendesignai/harness/package.json", "deny", "`npm ci`"],
    ["app/node_modules/.pnpm/@opendesignai+harness@1.2.3/package.json", "deny", "`npm ci`"],
    [
      "policies/lock.json",
      "deny",
      "owner to make the change and explain why it is needed in the PR",
    ],
    [".oxlintrc.json", "ask", "Use an edit tool for a targeted lint config change"],
    [".harness/config.json", "ask", "Use an edit tool to update the harness checks"],
    ["knip.config.ts", "ask", "Use an edit tool for a targeted Knip config change"],
    [".github/workflows/ci.yml", "ask", "Use an edit tool to change the workflow configuration"],
    ["package.json", "ask", "Use an edit tool for scripts or the package manager for dependencies"],
    ["pnpm-lock.yaml", "ask", "Regenerate the lockfile with the repository's package manager"],
    ["pnpm-workspace.yaml", "ask", "run `pnpm install`"],
    [".gitattributes", "ask", "`od-harness init` to refresh managed entries"],
    [".claude/settings.json", "ask", "`od-harness init` to regenerate the managed hook"],
    [".claude/settings.local.json", "ask", "Use an edit tool for local Claude settings"],
    [".codex/config.toml", "ask", "Use an edit tool for project Codex settings"],
    [".harness/sandbox.generated.json", "ask", "refresh the sandbox record"],
    [
      ".agents/plugins/marketplace.json",
      "ask",
      "Use an edit tool to update repository plugin settings",
    ],
    ["AGENTS.md", "ask", "`od-harness agents sync`"],
    ["scripts/check.ts", "ask", "explain the change in the PR for code owner review"],
  ])("gives a next step for %s in edit and shell feedback", (file, decision, hint) => {
    const edit = evaluateEditTool([{ path: file, fullOverwrite: true }], context);
    const { verdict: shell } = evaluateShellCommand(`echo content > '${file}'`, context);
    expect(edit.decision).toBe(decision);
    expect(shell.decision).toBe("deny");
    const shellStep = shell.reason.split(". ").at(-1);
    expect(shellStep).toContain(hint);
    expect(shellStep?.length).toBeLessThanOrEqual(160);
    const editStep = edit.reason.split(". ").at(-1);
    if (shellStep?.startsWith("Use an edit tool")) {
      // The edit tool is already in use, so only the review guidance remains.
      expect(editStep).toBe("Keep the change targeted and request code owner review in the PR.");
    } else {
      expect(editStep).toContain(hint);
    }
    expect(editStep?.length).toBeLessThanOrEqual(160);
  });

  it("keeps the explicit-files hint for shell globs that reach protected paths", () => {
    const { verdict } = evaluateShellCommand("rm *.json", context);
    expect(verdict.decision).toBe("deny");
    expect(verdict.reason).toContain("Name the files explicitly.");
  });
});
