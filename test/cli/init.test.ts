import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runAgentsDocs } from "../../src/cli/agents/docs.ts";
import { childEnv } from "../../src/cli/child-env.ts";
import { runInit } from "../../src/cli/init.ts";
import { main } from "../../src/cli/main.ts";
import { createCoreHookRegistry, dispatchHook, type AgentKind } from "../../src/hook/index.ts";
import { createRepo, type TempRepo } from "./repo.ts";

const PACKAGE = "@opendesignai/harness";
const VERSION = "0.2.0-alpha.0";
const CODEX = ".codex/hooks.json";
const CLAUDE = ".claude/settings.json";
const AGY = ".agents/hooks.json";

let repo: TempRepo;

interface Hook {
  command: string;
  args?: string[];
  timeout: number;
  onFailure?: string;
}

interface Group {
  matcher?: string;
  hooks: Hook[];
}

function read(file: string, root = repo.dir): string {
  return readFileSync(path.join(root, file), "utf8");
}

function json(file: string, value: object): void {
  repo.write(file, JSON.stringify(value));
}

function manifest(spec: string, name = PACKAGE): void {
  json("package.json", { devDependencies: { [name]: spec } });
}

function packageLock(name = PACKAGE, ...aliases: string[]): void {
  json("package-lock.json", {
    lockfileVersion: 3,
    packages: Object.fromEntries(
      [name, ...aliases].map((entry) => [
        `node_modules/${entry}`,
        {
          name: PACKAGE,
          version: VERSION,
          resolved: `https://registry.npmjs.org/${PACKAGE}/-/harness-${VERSION}.tgz`,
          integrity: "sha512-Zml4dHVyZQ==",
        },
      ]),
    ),
  });
}

beforeEach(() => {
  repo = createRepo();
  repo.write(".github/CODEOWNERS", "* @platform/owners\n");
  repo.write("AGENTS.md", "Keep agent instructions here.\n");
  manifest(VERSION);
  packageLock();
});
afterEach(() => {
  repo.cleanup();
  vi.restoreAllMocks();
});

it("generates byte-identical Codex hooks in two clones and gives each a clean rerun", () => {
  repo.commit();
  const holder = createRepo();
  try {
    const clones = [path.join(holder.dir, "first clone"), path.join(holder.dir, "second clone")];
    for (const dir of clones) {
      holder.git("clone", "-q", repo.dir, dir);
      expect(runInit(dir, false).notes).toHaveLength(12);
      holder.git("-C", dir, "add", "-A");
      expect(runInit(dir, false).notes).toEqual([]);
      expect(holder.git("-C", dir, "diff", "--exit-code")).toBe("");
      expect(runInit(dir, true).ok).toBe(true);
    }
    expect(read(CODEX, clones[0])).toBe(read(CODEX, clones[1]));
  } finally {
    holder.cleanup();
  }
});

it("generates Codex rules without an ordinary push prompt and upgrades the 0.9.0 rules", () => {
  expect(runInit(repo.dir, false).ok).toBe(true);
  const current = read(".codex/rules/od-harness.rules");
  expect(current).not.toContain('pattern = ["git", "push"]');
  expect(current).toContain('pattern = ["gh", "pr", "merge"]');
  expect(current).toContain('pattern = ["git", "reset", "--hard"]');
  expect(current).toContain('decision = "forbidden"');
  expect(current).toContain('pattern = ["git", "clean"');
  expect(current).toContain('pattern = ["rm", ["-rf"');
  expect(current).toContain('pattern = [["npm", "pnpm", "yarn"], "publish"]');

  const legacyPushRule = `prefix_rule(
    pattern = ["git", "push"],
    decision = "prompt",
    justification = "Confirm the remote and branch before publishing commits.",
    match = ["git push", "git push origin feat/x", "git push -u origin HEAD"],
    not_match = ["git pull", "git -C sub push"],
)

`;
  repo.write(".codex/rules/od-harness.rules", legacyPushRule + current);
  expect(runInit(repo.dir, true).errors).toEqual([
    ".codex/rules/od-harness.rules differs from generated configuration. Run od-harness init.",
  ]);
  expect(runInit(repo.dir, false).notes).toContain("Wrote .codex/rules/od-harness.rules");
  expect(read(".codex/rules/od-harness.rules")).toBe(current);
  expect(runInit(repo.dir, true).ok).toBe(true);
});

it("validates hook mode without changing installed commands or trust", () => {
  json(".harness/config.json", { hooks: { mode: "advisory" } });
  expect(runInit(repo.dir, false).ok).toBe(true);
  expect(runInit(repo.dir, true).ok).toBe(true);
  for (const mode of ["enforce", undefined]) {
    json(".harness/config.json", { hooks: { mode } });
    expect(runInit(repo.dir, true).ok).toBe(true);
  }
  json(".harness/config.json", { hooks: { mode: "advise" } });
  expect(() => runInit(repo.dir, true)).toThrow(
    '.harness/config.json: hooks.mode must be "enforce" or "advisory"',
  );
});

it("upgrades the Codex pre-tool hook and prompts for new trust only when rewriting it", () => {
  const initial = runInit(repo.dir, false);
  expect(initial.ok).toBe(true);
  expect(initial.notes).not.toContainEqual(expect.stringContaining("Codex /hooks"));
  const current = read(CODEX);
  expect(current.match(/"onFailure"/g)).toHaveLength(1);
  expect(agentHooks("codex").pre).toMatchObject([
    { matcher: "^(Bash|apply_patch)$", hooks: [{ onFailure: "block" }] },
  ]);
  const legacy = current.replace(/,\s*"onFailure": "block"/, "");
  repo.write(CODEX, legacy);
  expect(runInit(repo.dir, true).errors).toEqual([expect.stringContaining(CODEX)]);
  expect(read(CODEX)).toBe(legacy);
  expect(runInit(repo.dir, false).notes).toEqual([
    `Wrote ${CODEX}`,
    expect.stringContaining("Codex /hooks"),
  ]);
  expect(read(CODEX)).toBe(current);
  expect(runInit(repo.dir, false).notes).toEqual([]);
  expect(runInit(repo.dir, true).ok).toBe(true);
});

it("checks via the CLI without writing and restores a hand-edited hook", () => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  expect(main(["init", "--check"], repo.dir)).toBe(1);
  expect(main(["init"], repo.dir)).toBe(0);
  const original = read(CODEX);
  repo.write(CODEX, original.replace('"timeout": 10', '"timeout": 9'));
  expect(main(["init", "--check"], repo.dir)).toBe(1);
  expect(read(CODEX)).toContain('"timeout": 9');
  expect(main(["init"], repo.dir)).toBe(0);
  expect(read(CODEX)).toBe(original);
  expect(main(["init", "--bogus"], repo.dir)).toBe(2);
});

it("installs skill references and checks for edits or omissions without writing", () => {
  const source = path.resolve(import.meta.dirname, "../../skills");
  const skill = "od-pre-pr-review/SKILL.md";
  const reference = "od-pre-pr-review/references/rule-intents.md";
  const installedReference = `.agents/skills/${reference}`;
  const original = read(reference, source);
  expect(original).not.toContain("\r\n");
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

  expect(main(["init"], repo.dir)).toBe(0);
  expect(read(installedReference)).toBe(original);
  expect(read(`.agents/skills/${skill}`)).toBe(read(skill, source));
  expect(read(`.claude/skills/${skill}`)).toBe(read(skill, source));
  expect(runAgentsDocs({ cwd: repo.dir }).findings).toEqual([]);
  expect(existsSync(path.join(repo.dir, `.claude/skills/${reference}`))).toBe(false);
  repo.commit();
  repo.git("config", "core.autocrlf", "true");
  repo.remove(installedReference);
  repo.git("checkout", "--", installedReference);
  expect(read(installedReference)).toBe(original);
  expect(main(["init", "--check"], repo.dir)).toBe(0);

  repo.write(installedReference, "Hand-edited reference\n");
  expect(main(["init", "--check"], repo.dir)).toBe(1);
  expect(error).toHaveBeenCalledWith(expect.stringContaining(`${installedReference} differs`));
  expect(read(installedReference)).toBe("Hand-edited reference\n");
  expect(main(["init"], repo.dir)).toBe(0);
  expect(read(installedReference)).toBe(original);

  repo.remove(installedReference);
  expect(main(["init", "--check"], repo.dir)).toBe(1);
  expect(error).toHaveBeenCalledWith(expect.stringContaining(`${installedReference} is missing`));
  expect(existsSync(path.join(repo.dir, installedReference))).toBe(false);
  expect(runAgentsDocs({ cwd: repo.dir }).findings.map(({ file, kind }) => [file, kind])).toEqual([
    [`.agents/skills/${skill}`, "link"],
    [`.claude/skills/${skill}`, "link"],
  ]);
});

it("reports disabled Claude Code hooks both when generating and when checking", () => {
  json(CLAUDE, { disableAllHooks: true });
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  expect(main(["init"], repo.dir)).toBe(1);
  expect(log).not.toHaveBeenCalledWith("od-harness init: OK");
  expect(error).toHaveBeenCalledWith(expect.stringContaining("Remove disableAllHooks"));
  expect(JSON.parse(read(CLAUDE)).disableAllHooks).toBe(true);
  expect(runInit(repo.dir, true).errors).toEqual([
    expect.stringContaining("Remove disableAllHooks"),
  ]);
});

it("retains Claude settings and unrelated attributes while repairing managed entries", () => {
  const userGroup = { matcher: "Bash", hooks: [{ type: "command", command: "user-check" }] };
  json(CLAUDE, {
    env: { CUSTOM_SETTING: "enabled" },
    hooks: { PreToolUse: [userGroup], UserPromptSubmit: [{ hooks: [] }] },
    permissions: { allow: ["Read"], deny: ["Bash(user-command *)"] },
  });
  repo.write(
    ".gitattributes",
    [
      "*.png binary",
      "/.agents/skills/od-*/** linguist-generated=true",
      "/.claude/skills/od-*/** linguist-generated=true",
      "*.txt text",
      "",
    ].join("\r\n"),
  );
  expect(runInit(repo.dir, false).ok).toBe(true);
  const clean = read(CLAUDE);
  expect(JSON.parse(clean)).toMatchObject({
    env: { CUSTOM_SETTING: "enabled" },
    hooks: {
      UserPromptSubmit: [{ hooks: [] }],
      PreToolUse: [
        userGroup,
        { hooks: [{ onFailure: "block" }] },
        { hooks: [{ onFailure: "block" }] },
      ],
    },
    permissions: {
      allow: ["Read"],
      deny: expect.arrayContaining(["Bash(user-command *)", "Edit(/oxlint-suppressions.json)"]),
    },
  });
  expect(read(".gitattributes")).toBe(
    [
      "*.png binary",
      "*.txt text",
      "# od-harness: generated skill copies",
      "/.agents/skills/od-*/** linguist-generated=true -text",
      "/.claude/skills/od-*/** linguist-generated=true -text",
      "",
    ].join("\r\n"),
  );
  repo.write(CLAUDE, clean.replace('"onFailure": "block"', '"onFailure": "continue"'));
  expect(runInit(repo.dir, true).errors).toContainEqual(expect.stringContaining(CLAUDE));
  expect(runInit(repo.dir, false).notes).toEqual([`Wrote ${CLAUDE}`]);
  expect(read(CLAUDE)).toBe(clean);
  repo.write(CODEX, read(CODEX).replaceAll("\n", "\r\n"));
  expect(runInit(repo.dir, true).ok).toBe(true);
});

it("normalizes reordered skill text attributes and preserves custom attributes", () => {
  const agents = "/.agents/skills/od-*/**";
  const claude = "/.claude/skills/od-*/**";
  const custom = [
    agents + " linguist-generated text eol=lf",
    claude + " linguist-generated text=auto",
    claude + " !text",
    "/.agents/skills/local/** -text linguist-generated",
  ];
  repo.write(
    ".gitattributes",
    [
      "# od-harness: generated skill copies",
      agents + " linguist-generated=true text",
      agents + " -text linguist-generated=true",
      claude + " !text !linguist-generated",
      claude + " text linguist-generated",
      ...custom,
      "",
    ].join("\n"),
  );
  expect(runInit(repo.dir, false).ok).toBe(true);
  expect(read(".gitattributes")).toBe(
    [
      ...custom,
      "# od-harness: generated skill copies",
      agents + " linguist-generated=true -text",
      claude + " linguist-generated=true -text",
      "",
    ].join("\n"),
  );
  expect(runInit(repo.dir, true).ok).toBe(true);
});

it("accepts equivalent skill attributes and leaves the edited file untouched", () => {
  runInit(repo.dir, false);
  const edited = [
    "# od-harness: generated skill copies",
    "  /.agents/skills/od-*/**\t-text  linguist-generated=true ",
    '"/.claude/skills/od-*/**" -text linguist-generated=true',
    "",
  ].join("\r\n");
  repo.write(".gitattributes", edited);

  expect(runInit(repo.dir, true)).toEqual({ ok: true, errors: [], notes: [] });
  expect(runInit(repo.dir, false)).toEqual({ ok: true, errors: [], notes: [] });
  expect(read(".gitattributes")).toBe(edited);
});

it("reuses a skill rule with extra attributes and reports a conflicting rule once", () => {
  const agents = "/.agents/skills/od-*/**";
  const claude = "/.claude/skills/od-*/**";
  const equivalent = `${agents}\t-text diff=markdown linguist-generated=true`;
  const conflicting = `${claude} linguist-generated=false text=auto diff=markdown`;
  repo.write(".gitattributes", `${equivalent}\n${conflicting}\n`);

  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  expect(main(["init"], repo.dir)).toBe(0);
  expect(log.mock.calls.flat().filter((line) => line.includes("conflicting"))).toEqual([
    expect.stringContaining(`.gitattributes has conflicting skill attributes for ${claude}.`),
  ]);
  const expected = [
    equivalent,
    conflicting,
    "# od-harness: generated skill copies",
    `${claude} linguist-generated=true -text`,
    "",
  ].join("\n");
  expect(read(".gitattributes")).toBe(expected);
  expect(runInit(repo.dir, false).notes).not.toContain("Wrote .gitattributes");
  expect(read(".gitattributes")).toBe(expected);
  expect(main(["init", "--check"], repo.dir)).toBe(0);
  const skill = ".claude/skills/od-feature-intake/SKILL.md";
  expect(repo.git("check-attr", "text", "linguist-generated", "--", skill)).toBe(
    `${skill}: text: unset\n${skill}: linguist-generated: true`,
  );
});

it("keeps the skill attributes effective after a later overlapping pattern", () => {
  const custom = "/.agents/skills/od-*/** linguist-generated=true -text diff=markdown\n";
  repo.write(".gitattributes", `${custom}*.md text=auto\n`);

  expect(runInit(repo.dir, false).ok).toBe(true);
  expect(read(".gitattributes")).toContain(custom);
  const skill = ".agents/skills/od-feature-intake/SKILL.md";
  expect(repo.git("check-attr", "text", "diff", "--", skill)).toBe(
    `${skill}: text: unset\n${skill}: diff: markdown`,
  );
  expect(runInit(repo.dir, false).notes).toEqual([]);
  expect(runInit(repo.dir, true).ok).toBe(true);
});

it.each([
  ["gh pr merge 12 --admin", "Bash(gh pr merge * --admin)"],
  ["gh pr merge --admin", "Bash(gh pr merge --admin *)"],
  ["gh pr merge 12 --admin --squash", "Bash(gh pr merge * --admin *)"],
])("generates a Claude Code deny rule for %s", (_command, rule) => {
  runInit(repo.dir, false);
  expect(JSON.parse(read(CLAUDE)).permissions.deny).toContain(rule);
});

it("respects CODEOWNERS location precedence, scope, and the last matching rule", () => {
  runInit(repo.dir, false);
  repo.write("CODEOWNERS", "* @ignored\n");
  repo.write(
    ".github/CODEOWNERS",
    "* @global\n/.codex/\n/.codex/* @direct # excludes rules subdirectory\n**/CLAUDE.md @docs\n",
  );
  expect(runInit(repo.dir, true).errors).toEqual([
    ".github/CODEOWNERS has no effective owner for .codex/rules/od-harness.rules.",
  ]);
  repo.write(".github/CODEOWNERS", "* @global\n/.codex/\n/.codex/** @override\n");
  expect(runInit(repo.dir, true).ok).toBe(true);
});

it.each(["/**", "**"])("applies the CODEOWNERS pattern %s to every generated path", (pattern) => {
  runInit(repo.dir, false);
  repo.write(".github/CODEOWNERS", `${pattern} @platform/owners\n`);
  expect(runInit(repo.dir, true).ok).toBe(true);
});

it("covers descendants with a CODEOWNERS directory path without a trailing slash", () => {
  runInit(repo.dir, false);
  repo.write(".github/CODEOWNERS", "* @global\n/.codex/\n/.codex @codex-owner\n");
  expect(runInit(repo.dir, true).ok).toBe(true);
});

it("requires a CODEOWNERS entry for bundled references as well as skill files", () => {
  runInit(repo.dir, false);
  repo.write(
    ".github/CODEOWNERS",
    "* @platform/owners\n/.agents/skills/od-*/**\n/.agents/skills/od-*/SKILL.md @platform/owners\n",
  );
  expect(runInit(repo.dir, true).errors).toEqual([
    ".github/CODEOWNERS has no effective owner for .agents/skills/od-pre-pr-review/references/contract-review.md.",
    ".github/CODEOWNERS has no effective owner for .agents/skills/od-pre-pr-review/references/rule-intents.md.",
  ]);
});

it.each([
  "file:../harness",
  "git+https://example.invalid/repo",
  "^0.2.0",
  "workspace:*",
  "https://example.invalid/harness.tgz",
])("rejects the harness declaration %s", (specifier) => {
  runInit(repo.dir, false);
  manifest(specifier);
  expect(runInit(repo.dir, true).errors).toContainEqual(
    expect.stringContaining("exact npm version"),
  );
});

it("validates npm aliases, overrides and registry resolutions", () => {
  runInit(repo.dir, false);
  json("package.json", {
    devDependencies: { [PACKAGE]: VERSION, "harness-alias": `npm:${PACKAGE}@${VERSION}` },
  });
  packageLock(PACKAGE, "harness-alias");
  expect(runInit(repo.dir, true).ok).toBe(true);
  const originalLock = read("package-lock.json");
  repo.write("package-lock.json", originalLock.replace("registry.npmjs.org", "example.invalid"));
  expect(runInit(repo.dir, true).errors).toContainEqual(
    expect.stringContaining("registry.npmjs.org"),
  );
  repo.write("package-lock.json", originalLock);
  json("package.json", {
    devDependencies: { [PACKAGE]: VERSION },
    overrides: { parent: { [PACKAGE]: { ".": "file:../harness" } } },
  });
  expect(runInit(repo.dir, true).errors).toContainEqual(expect.stringContaining("overrides"));
});

it("requires a dependency under the package name used by doctor and the launcher", () => {
  runInit(repo.dir, false);
  manifest(`npm:${PACKAGE}@${VERSION}`, "harness-alias");
  packageLock("harness-alias");
  expect(runInit(repo.dir, true).errors).toEqual([
    expect.stringContaining("under its original name"),
  ]);
});

it("validates named catalogs and pnpm 12 multi-document locks", () => {
  runInit(repo.dir, false);
  repo.remove("package-lock.json");
  manifest("catalog:platform");
  repo.write("pnpm-workspace.yaml", `catalogs:\n  platform:\n    '${PACKAGE}': ${VERSION}\n`);
  const lock = `---\nimporters: { .: {} }\npackages: {}\n---\nimporters:\n  .:\n    devDependencies:\n      '${PACKAGE}':\n        specifier: 'catalog:platform'\n        version: ${VERSION}(oxlint@1.96.0)\npackages:\n  '${PACKAGE}@${VERSION}':\n    resolution: { integrity: sha512-Zml4dHVyZQ== }\n`;
  repo.write("pnpm-lock.yaml", lock);
  expect(runInit(repo.dir, true).ok).toBe(true);
  repo.write(
    "pnpm-lock.yaml",
    lock.replace("integrity:", "tarball: https://example.invalid/archive.tgz, integrity:"),
  );
  expect(runInit(repo.dir, true).errors).toContainEqual(expect.stringContaining("pnpm-lock.yaml"));
});

const registryDependency = { [PACKAGE]: { specifier: VERSION, version: VERSION } };

function pnpmLock(importers: Record<string, unknown>): void {
  json("pnpm-lock.yaml", {
    importers,
    packages: { [`${PACKAGE}@${VERSION}`]: { resolution: { integrity: "sha512-Zml4dHVyZQ==" } } },
  });
}

it("checks repeated pnpm importer entries across dependency sections", () => {
  runInit(repo.dir, false);
  pnpmLock({
    ".": {
      dependencies: { [PACKAGE]: { specifier: "link:../harness", version: "link:../harness" } },
      devDependencies: registryDependency,
    },
  });
  expect(runInit(repo.dir, true).errors).toEqual([expect.stringContaining("pnpm-lock.yaml")]);
});

it.each(["link", "file", "portal"])(
  "rejects a %s: resolution in another pnpm importer",
  (protocol) => {
    runInit(repo.dir, false);
    pnpmLock({
      ".": { devDependencies: registryDependency },
      "packages/app": {
        dependencies: { [PACKAGE]: { specifier: VERSION, version: `${protocol}:../../harness` } },
      },
    });
    expect(runInit(repo.dir, true).errors).toEqual([expect.stringContaining("pnpm-lock.yaml")]);
  },
);

it("checks pnpm workspace aliases that declare the harness in a lockfile specifier", () => {
  runInit(repo.dir, false);
  pnpmLock({
    ".": { devDependencies: registryDependency },
    "packages/app": {
      optionalDependencies: {
        tooling: { specifier: `npm:${PACKAGE}@${VERSION}`, version: "file:../../harness" },
      },
    },
  });
  expect(runInit(repo.dir, true).errors).toEqual([expect.stringContaining("pnpm-lock.yaml")]);
});

it.each([
  ["overrides", "harness-alias"],
  ["overrides", "parent@>=1>harness-alias@>=0.1"],
  ["resolutions", "**/@tooling/harness-alias@*"],
  ["resolutions", "**/@tooling/harness-alias@>=0.1"],
])("rejects non-registry %s for %s", (field, selector) => {
  runInit(repo.dir, false);
  const alias = field === "resolutions" ? "@tooling/harness-alias" : "harness-alias";
  const devDependencies = { [PACKAGE]: VERSION, [alias]: `npm:${PACKAGE}@${VERSION}` };
  packageLock(PACKAGE, alias);
  json("package.json", { devDependencies, [field]: { [selector]: "file:../harness" } });
  expect(runInit(repo.dir, true).errors).toEqual([expect.stringContaining("overrides")]);
  json("package.json", { devDependencies });
  expect(runInit(repo.dir, true).ok).toBe(true);
});

function agentHooks(agent: AgentKind): { pre: Group[]; stop: Hook } {
  const file = { cc: CLAUDE, codex: CODEX, agy: AGY }[agent];
  const config = JSON.parse(read(file))[agent === "agy" ? "od-harness" : "hooks"];
  return {
    pre: config.PreToolUse,
    stop: agent === "agy" ? config.Stop[0] : config.Stop[0].hooks[0],
  };
}

function shellRun(command: string, shell: "sh" | "cmd" | "powershell") {
  const options = { cwd: repo.dir, encoding: "utf8" as const, timeout: 10_000 };
  if (shell === "sh") return spawnSync("sh", ["-c", command], options);
  if (shell === "cmd") {
    return spawnSync("cmd.exe", ["/d", "/s", "/c", command], {
      ...options,
      windowsVerbatimArguments: true,
    });
  }
  // Running the generated command through PowerShell has exceeded 20 s on hosted runners.
  // These fixtures check generated command parsing and exit status.
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "-"], {
    ...options,
    timeout: 45_000,
    input: `${command}\r\nexit $LASTEXITCODE\r\n`,
  });
  if (result.error) throw result.error;
  return result;
}

function runGeneratedHook(agent: AgentKind, hook: Hook) {
  if (agent === "cc") {
    const result = spawnSync(hook.command, hook.args ?? [], {
      cwd: repo.dir,
      encoding: "utf8",
      env: childEnv({ CLAUDE_PROJECT_DIR: repo.dir }),
    });
    return [{ launcher: "exec", result }];
  }
  // Antigravity runs hooks with `cmd /c` on Windows; Codex commands must also parse in PowerShell.
  const windows = agent === "agy" ? (["cmd"] as const) : (["cmd", "powershell"] as const);
  const shells = process.platform === "win32" ? windows : (["sh"] as const);
  return shells.map((launcher) => ({ launcher, result: shellRun(hook.command, launcher) }));
}

it.each(["cc", "codex", "agy"] as const)(
  "routes %s deny and Stop hooks and keeps the instruction stub small",
  async (agent) => {
    runInit(repo.dir, false);
    const { pre, stop } = agentHooks(agent);
    const tool = agent === "agy" ? "run_command" : "Bash";
    const command = "git push origin main";
    const result = await dispatchHook(createCoreHookRegistry(), {
      agent,
      event: "pre-bash",
      repoRoot: repo.dir,
      rawStdin: JSON.stringify(
        agent === "agy"
          ? { cwd: repo.dir, toolCall: { name: tool, args: { CommandLine: command } } }
          : { cwd: repo.dir, tool_name: tool, tool_input: { command } },
      ),
    });
    const output = JSON.parse(result.output.stdout);
    expect(agent === "agy" ? output.decision : output.hookSpecificOutput.permissionDecision).toBe(
      "deny",
    );
    expect(pre.some((entry) => new RegExp(entry.matcher ?? "^$").test(tool))).toBe(true);
    expect(stop.args?.at(-1) ?? stop.command.split(" ").at(-1)).toBe("stop");
    expect(stop.timeout).toBe(180);
    expect(read("CLAUDE.md")).toBe("@AGENTS.md\n");
    expect(Buffer.byteLength(read("AGENTS.md"))).toBeLessThanOrEqual(12_288);
  },
);

it.each(["cc", "codex", "agy"] as const)("passes the generated %s arguments to Node", (agent) => {
  runInit(repo.dir, false);
  json(`node_modules/${PACKAGE}/package.json`, {
    name: PACKAGE,
    exports: { "./hook": "./hook.cjs" },
  });
  repo.write(
    `node_modules/${PACKAGE}/hook.cjs`,
    // Antigravity's pre-tool supervisor forwards only a decision, so the arguments ride in one.
    "exports.runHook = (...args) => console.log(JSON.stringify(args[0] === 'agy' ? { decision: 'allow', reason: JSON.stringify(args) } : args));\n",
  );
  const config = agentHooks(agent).pre[0]?.hooks[0];
  if (!config) throw new Error("missing generated command");
  for (const { launcher, result } of runGeneratedHook(agent, config)) {
    expect(result.status, `${launcher}: ${result.stderr}`).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(agent === "agy" ? JSON.parse(output.reason) : output).toEqual([agent, "pre-bash"]);
  }
});

it.each(["cc", "codex", "agy"] as const)(
  "lets %s continue when the harness is missing",
  (agent) => {
    runInit(repo.dir, false);
    const { pre } = agentHooks(agent);
    for (const hook of pre.flatMap((group) => group.hooks)) {
      for (const { launcher, result } of runGeneratedHook(agent, hook)) {
        expect(result.status, `${launcher}: ${result.stderr}`).toBe(0);
        const notice = expect.stringContaining("od-harness is not installed");
        expect(JSON.parse(result.stdout)).toEqual(
          agent === "agy" ? { decision: "allow", reason: notice } : { systemMessage: notice },
        );
      }
    }
  },
);

it.each(["cc", "codex", "agy"] as const)(
  "reports a %s hook load error and blocks only pre-tool hooks",
  (agent) => {
    runInit(repo.dir, false);
    json(`node_modules/${PACKAGE}/package.json`, {
      name: PACKAGE,
      exports: { "./hook": "./hook.cjs" },
    });
    repo.write(`node_modules/${PACKAGE}/hook.cjs`, "throw new Error('fixture load failure');\n");
    const { pre, stop } = agentHooks(agent);
    for (const hook of [...pre.flatMap((group) => group.hooks), stop]) {
      for (const { launcher, result } of runGeneratedHook(agent, hook)) {
        // Antigravity 1.5.25 lets a non-zero exit through; only an explicit decision blocks.
        const blocks = agent === "agy" ? 0 : 2;
        expect(result.status, `${launcher}: ${result.stderr}`).toBe(hook === stop ? 0 : blocks);
        expect(result.stderr).toContain("od-harness hook could not load");
        if (agent === "agy" && hook !== stop) {
          expect(JSON.parse(result.stdout)).toEqual({
            decision: "deny",
            reason: expect.stringContaining("od-harness hook could not load"),
          });
        }
      }
    }
  },
);
