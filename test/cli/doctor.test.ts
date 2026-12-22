import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGY_SETTINGS, CODEX_SETTINGS, claudeSettings } from "../../src/cli/agent-hooks.ts";
import { childEnv } from "../../src/cli/child-env.ts";
import { runDoctor } from "../../src/cli/doctor.ts";
import type { Guardrail } from "../../src/cli/guardrails.ts";
import { main } from "../../src/cli/main.ts";
import { createRepo, type TempRepo } from "./repo.ts";

const PACKAGE = "@opendesignai/harness";
const VERSION = "0.2.0-alpha.0";
const MANIFEST = `node_modules/${PACKAGE}/package.json`;
const HOOKS = ".codex/hooks.json";

let repo: TempRepo;

interface ProjectLayer {
  name: { type: string; dotCodexFolder?: string };
  disabledReason: string | null;
}

function server({
  directory = repo.dir,
  source = directory,
  projectTrusted = true,
  trustStatus = "trusted",
  enabled = true,
  layers = [
    { name: { type: "project" }, disabledReason: projectTrusted ? null : "project is disabled" },
  ],
}: {
  directory?: string;
  source?: string;
  projectTrusted?: boolean;
  trustStatus?: string;
  enabled?: boolean;
  layers?: ProjectLayer[];
} = {}): void {
  const cwd = realpathSync.native(directory);
  const sourcePath = path.toNamespacedPath(path.join(realpathSync.native(source), HOOKS));
  const hook = { source: "project", sourcePath, eventName: "preToolUse", trustStatus, enabled };
  const config = { layers };
  const hooks = {
    data: [
      {
        cwd: path.toNamespacedPath(cwd),
        errors: [],
        warnings: [],
        hooks: [
          { ...hook, source: "user", trustStatus: "untrusted" },
          ...(projectTrusted ? [hook] : []),
        ],
      },
    ],
  };
  const script = `import { createInterface } from 'node:readline';
const methods = ['initialize', 'initialized', 'config/read', 'hooks/list'];
const results = [{}, null, ${JSON.stringify(config)}, ${JSON.stringify(hooks)}];
let index = 0;
if (process.argv.slice(2).join(' ') !== 'app-server --stdio') process.exit(1);
for await (const line of createInterface({ input: process.stdin })) {
  const entry = JSON.parse(line);
  if (entry.method !== methods[index]) process.exit(1);
  if (index === 2 && (entry.params.cwd !== ${JSON.stringify(cwd)} || !entry.params.includeLayers)) process.exit(1);
  if (index === 3 && entry.params.cwds[0] !== ${JSON.stringify(cwd)}) process.exit(1);
  if (entry.id !== undefined) console.log(JSON.stringify({ id: entry.id, result: results[index] }));
  index++;
}
`;
  if (process.platform === "win32") {
    repo.write("bin/codex.mjs", script);
    repo.write("bin/codex.cmd", `@"${process.execPath}" "%~dp0codex.mjs" %*\r\n`);
  } else {
    repo.write("bin/codex", `#!/usr/bin/env node\n${script}`);
    chmodSync(path.join(repo.dir, "bin/codex"), 0o755);
  }
}

beforeEach(() => {
  repo = createRepo();
  repo.write("package.json", JSON.stringify({ devDependencies: { [PACKAGE]: VERSION } }));
  repo.write(MANIFEST, JSON.stringify({ name: PACKAGE, version: VERSION }));
  repo.write(HOOKS, '{"hooks":{}}\n');
  const env = childEnv({});
  vi.stubEnv(
    "PATH",
    `${path.join(repo.dir, "bin")}${path.delimiter}${env["PATH"] ?? env["Path"] ?? ""}`,
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  repo.cleanup();
});

it("reports trusted project hooks without writing to the repository or changing trust", async () => {
  server();
  repo.stage();
  expect(await runDoctor(repo.dir)).toMatchObject({ ok: true, errors: [] });
  expect(repo.git("diff", "--exit-code")).toBe("");
  expect(repo.git("ls-files", "--others", "--exclude-standard")).toBe("");
  expect(readFileSync(path.join(repo.dir, HOOKS), "utf8")).toBe('{"hooks":{}}\n');
});

it.each(["enforce", "advisory"])(
  "reports the launch project's %s mode without changing trust checks",
  async (mode) => {
    server();
    repo.write(".harness/config.json", JSON.stringify({ hooks: { mode } }));
    const result = await runDoctor(repo.dir);
    expect(result.ok).toBe(true);
    expect(result.notes).toContainEqual(expect.stringContaining("hooks.mode: " + mode));
  },
);

it("H18 explains inactive agy hooks outside the attached workspace without failing doctor", async () => {
  server();
  repo.write(".agents/hooks.json", '{"hooks":{}}');
  const result = await runDoctor(repo.dir);
  expect(result.ok).toBe(true);
  expect(result.notes).toContainEqual(
    expect.stringMatching(/agy 1\.5\.31.*scratch\/.*Hooks are inactive.*workspace.*project root/),
  );
});

it("does not explain agy hooks when .agents/hooks.json is a directory", async () => {
  server();
  mkdirSync(path.join(repo.dir, ".agents/hooks.json"), { recursive: true });
  const result = await runDoctor(repo.dir);
  expect(result.ok).toBe(true);
  expect(result.notes).not.toContainEqual(expect.stringContaining("agy 1.5.31"));
});

it("keeps doctor passing when .agents is a file", async () => {
  server();
  writeFileSync(path.join(repo.dir, ".agents"), "plain\n");
  const result = await runDoctor(repo.dir);
  expect(result).toMatchObject({ ok: true, errors: [] });
  expect(result.notes).toContain("Codex project hooks are enabled and trusted.");
  expect(result.notes).not.toContainEqual(expect.stringContaining("agy 1.5.31"));
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "keeps doctor passing when .agents cannot be read",
  async () => {
    server();
    const agents = path.join(repo.dir, ".agents");
    mkdirSync(agents);
    chmodSync(agents, 0o000);
    try {
      const result = await runDoctor(repo.dir);
      expect(result).toMatchObject({ ok: true, errors: [] });
      expect(result.notes).toContain("Codex project hooks are enabled and trusted.");
    } finally {
      chmodSync(agents, 0o755);
    }
  },
);

it("warns about unknown config keys without changing the result", async () => {
  server();
  repo.write(
    ".harness/config.json",
    JSON.stringify({ hooks: { denyDeepPackageScript: true }, verfy: {} }),
  );
  const result = await runDoctor(repo.dir);
  expect(result).toMatchObject({ ok: true, errors: [] });
  expect(result.notes).toContainEqual(
    expect.stringMatching(/^Warning: .*unknown key hooks\.denyDeepPackageScript\b/),
  );
  expect(result.notes).toContainEqual(expect.stringContaining("unknown key verfy,"));
  repo.write(".harness/config.json", JSON.stringify({ hooks: { denyDeepPackageScripts: true } }));
  expect((await runDoctor(repo.dir)).notes).not.toContainEqual(
    expect.stringContaining("unknown key"),
  );
});

it("finds disabled project configuration separately from untrusted hooks", async () => {
  server({ projectTrusted: false });
  const result = await runDoctor(repo.dir);
  expect(result.ok).toBe(false);
  expect(result.errors).toEqual([expect.stringContaining("project configuration is disabled")]);
});

it.each(["trusted", "untrusted"])(
  "reports %s hooks from the primary checkout when run in a linked worktree",
  async (trustStatus) => {
    repo.commit();
    const directory = path.join(repo.dir, "linked checkout");
    repo.git("worktree", "add", "--detach", directory);
    server({
      directory,
      source: repo.dir,
      trustStatus,
      layers: [projectLayer(directory)],
    });
    const result = await runDoctor(directory);
    expect(result.ok).toBe(trustStatus === "trusted");
    expect(result.errors).toEqual(
      trustStatus === "trusted" ? [] : [expect.stringContaining("hook is untrusted")],
    );
  },
);

function projectLayer(directory: string, disabledReason: string | null = null): ProjectLayer {
  return {
    name: {
      type: "project",
      dotCodexFolder: path.toNamespacedPath(path.join(realpathSync.native(directory), ".codex")),
    },
    disabledReason,
  };
}

it("ignores disabled project configuration in a directory outside the repository", async () => {
  server({
    layers: [projectLayer(path.dirname(repo.dir), "untrusted parent"), projectLayer(repo.dir)],
  });
  expect(await runDoctor(repo.dir)).toMatchObject({ ok: true, errors: [] });
});

it("requires a hook source in the repository even if an ancestor also has project hooks", async () => {
  const parent = path.dirname(repo.dir);
  server({ source: parent, layers: [projectLayer(parent), projectLayer(repo.dir)] });
  expect((await runDoctor(repo.dir)).errors).toEqual([
    expect.stringContaining("Codex did not load .codex/hooks.json"),
  ]);
});

it.each(["modified", "untrusted"])(
  "reports %s project hooks and returns exit 1",
  async (trustStatus) => {
    server({ trustStatus });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await main(["doctor"], repo.dir)).toBe(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining(`hook is ${trustStatus}`));
    expect(main(["doctor", "--trust"], repo.dir)).toBe(2);
  },
);

it("reports disabled hooks and a missing local installation", async () => {
  server({ enabled: false });
  repo.remove(MANIFEST);
  const result = await runDoctor(repo.dir);
  expect(result.errors).toEqual([
    expect.stringContaining(`${PACKAGE} is missing`),
    expect.stringContaining("hook is disabled"),
  ]);
});

it("checks the installed version against the repository's pnpm catalog", async () => {
  server();
  repo.write("package.json", JSON.stringify({ devDependencies: { [PACKAGE]: "catalog:" } }));
  repo.write("pnpm-workspace.yaml", `catalog:\n  '${PACKAGE}': 0.3.0-alpha.0\n`);
  const result = await runDoctor(repo.dir);
  expect(result.errors).toEqual([
    expect.stringContaining("does not match the declared version (0.3.0-alpha.0)"),
  ]);
});

function summary(guardrails: readonly Guardrail[]): string[] {
  return guardrails.map(
    ({ name, configured, active, exercised }) =>
      `${name.split(" (")[0]}: ${configured} ${active} ${exercised}`,
  );
}

describe("guardrail summary", () => {
  let temp: string;

  beforeEach(() => {
    temp = mkdtempSync(path.join(realpathSync.native(tmpdir()), "od-harness-doctor-"));
    for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, temp);
    vi.stubEnv("HOME", temp);
    vi.stubEnv("USERPROFILE", temp);
    vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
    repo.write(".claude/settings.json", JSON.stringify(claudeSettings(undefined, "settings")));
    repo.write(HOOKS, JSON.stringify(CODEX_SETTINGS));
    repo.write(".agents/hooks.json", JSON.stringify(AGY_SETTINGS));
    repo.write(
      ".harness/config.json",
      JSON.stringify({ hooks: { stopCommand: ["od-harness", "verify"], watchFiles: true } }),
    );
  });
  afterEach(() => rmSync(temp, { recursive: true, force: true }));

  function stateDir(): string {
    const dir = path.join(temp, process.getuid ? `od-harness-${process.getuid()}` : "od-harness");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  function record(rows: Record<string, unknown>[]): void {
    const day = new Date().toISOString().slice(0, 10);
    const text = rows.map((row) => `${JSON.stringify({ time: day, ...row })}\n`).join("");
    writeFileSync(path.join(stateDir(), `decisions-${day}.jsonl`), text, { mode: 0o600 });
  }

  it("reports configured, active and exercised guardrails from local records", async () => {
    server();
    const root = realpathSync.native(repo.dir);
    const repoHash = createHash("sha256").update(root).digest("hex");
    record([
      { agent: "cc", event: "pre-bash", decision: "allow", ruleId: "allow", repoHash },
      { agent: "cc", event: "pre-edit", decision: "deny", ruleId: "edit-deny-file", repoHash },
      {
        agent: "agy",
        event: "stop",
        decision: "allow-with-notice",
        ruleId: "watched-files",
        repoHash,
      },
      { agent: "codex", event: "pre-bash", decision: "allow", ruleId: "allow", repoHash: "other" },
    ]);
    writeFileSync(
      path.join(stateDir(), `cc-${"a".repeat(64)}.json`),
      JSON.stringify({
        version: 1,
        pending: {},
        stopProgress: { [root]: { blocks: 0 } },
        repositories: { [root]: { stopChecks: 2 }, "/elsewhere": { stopChecks: 5 } },
      }),
      { mode: 0o600 },
    );
    const before = repo.git("status", "--porcelain", "--untracked-files=all");
    const result = await runDoctor(repo.dir);
    expect(result.ok).toBe(true);
    expect(summary(result.guardrails)).toEqual([
      "Claude Code hooks: true true 2",
      "Codex hooks: true true 0",
      "Antigravity hooks: true true 1",
      "Stop check: true true 2",
      "Independent review: false false 0",
      "Watched files advisory: true true 1",
      "OS sandbox: false false null",
      "CI gates: false null null",
    ]);
    expect(result.notes).toContain("- Claude Code hooks: yes / yes / 2");
    expect(repo.git("status", "--porcelain", "--untracked-files=all")).toBe(before);
  });

  it("marks partial, uninstalled and untrusted hooks inactive and unknown records", async () => {
    vi.stubEnv("OD_HARNESS_HOOK_LOG", "0");
    const settings = claudeSettings(undefined, "settings") as { hooks: Record<string, unknown> };
    delete settings.hooks["Stop"];
    repo.write(".claude/settings.json", JSON.stringify(settings));
    repo.remove(MANIFEST);
    const result = await runDoctor(repo.dir);
    expect(result.ok).toBe(false);
    expect(summary(result.guardrails).slice(0, 4)).toEqual([
      "Claude Code hooks: false false null",
      "Codex hooks: true false null",
      "Antigravity hooks: true false null",
      "Stop check: true false null",
    ]);
    expect(result.guardrails[0]?.detail).toBe(
      "4 of 5 hooks match the generated settings; run od-harness init",
    );
  });

  it("reports Stop guardrails as unknown when the only Stop hook is an unverifiable Codex hook", async () => {
    repo.remove(".claude/settings.json");
    repo.remove(".agents/hooks.json");
    // A Codex CLI that cannot answer: trust is unknown, not refused.
    if (process.platform === "win32") {
      repo.write("bin/codex.cmd", "@exit /b 1\r\n");
    } else {
      repo.write("bin/codex", "#!/bin/sh\nexit 1\n");
      chmodSync(path.join(repo.dir, "bin/codex"), 0o755);
    }
    const result = await runDoctor(repo.dir);
    expect(summary(result.guardrails).slice(0, 6)).toEqual([
      "Claude Code hooks: false false 0",
      "Codex hooks: true null 0",
      "Antigravity hooks: false false 0",
      "Stop check: true null 0",
      "Independent review: false false 0",
      "Watched files advisory: true null 0",
    ]);
  });

  it.each([
    [undefined, true, undefined, "~/.claude/settings.json"],
    [false, true, undefined, "~/.claude/settings.json"],
    [undefined, true, false, undefined],
    [true, false, undefined, ".claude/settings.json"],
    [true, undefined, false, undefined],
    [true, false, "malformed", ".claude/settings.json"],
    [true, true, undefined, "~/.claude/settings.json and .claude/settings.json"],
    [true, undefined, undefined, ".claude/settings.json"],
    [true, "malformed", undefined, ".claude/settings.json"],
    [false, false, true, ".claude/settings.local.json"],
  ] as const)(
    "resolves disableAllHooks for project %s, user %s, local %s",
    async (project, user, local, source) => {
      server();
      repo.write(
        ".claude/settings.json",
        JSON.stringify({
          ...claudeSettings(undefined, "settings"),
          disableAllHooks: project,
        }),
      );
      if (user !== undefined) {
        mkdirSync(path.join(temp, ".claude"));
        writeFileSync(
          path.join(temp, ".claude/settings.json"),
          user === "malformed" ? "{" : JSON.stringify({ disableAllHooks: user }),
        );
      }
      if (local !== undefined) {
        repo.write(
          ".claude/settings.local.json",
          local === "malformed" ? "{" : JSON.stringify({ disableAllHooks: local }),
        );
      }
      const hook = (await runDoctor(repo.dir)).guardrails[0];
      expect(hook).toMatchObject({ configured: true, active: !source });
      expect(hook?.detail).toBe(source && `disableAllHooks is set in ${source}`);
    },
  );

  it("reads Claude user settings from CLAUDE_CONFIG_DIR", async () => {
    server();
    vi.stubEnv("CLAUDE_CONFIG_DIR", temp);
    writeFileSync(path.join(temp, "settings.json"), '{"disableAllHooks":true}');
    expect((await runDoctor(repo.dir)).guardrails[0]).toMatchObject({
      active: false,
      detail: "disableAllHooks is set in $CLAUDE_CONFIG_DIR/settings.json",
    });
  });

  it("does not count disabled, moved or weakened hooks", async () => {
    server();
    const settings = JSON.parse(JSON.stringify(claudeSettings(undefined, "settings"))) as {
      hooks: Record<string, { hooks: Record<string, unknown>[] }[]>;
    };
    repo.write(".claude/settings.local.json", JSON.stringify({ disableAllHooks: true }));
    const disabled = await runDoctor(repo.dir);
    expect(disabled.guardrails[0]).toMatchObject({
      configured: true,
      active: false,
      detail: "disableAllHooks is set in .claude/settings.local.json",
    });
    repo.remove(".claude/settings.local.json");
    delete settings.hooks["PreToolUse"]?.[0]?.hooks[0]?.["onFailure"];
    repo.write(".claude/settings.json", JSON.stringify(settings));
    const codex = JSON.parse(JSON.stringify(CODEX_SETTINGS)) as typeof settings;
    delete codex.hooks["PreToolUse"]?.[0]?.hooks[0]?.["onFailure"];
    repo.write(HOOKS, JSON.stringify(codex));
    repo.write(
      ".agents/hooks.json",
      JSON.stringify({ backup: AGY_SETTINGS["od-harness"], "od-harness": {} }),
    );
    const weakened = await runDoctor(repo.dir);
    expect(summary(weakened.guardrails).slice(0, 3)).toEqual([
      "Claude Code hooks: false false 0",
      "Codex hooks: false false 0",
      "Antigravity hooks: false false 0",
    ]);
  });
});

it("warns about each 0.9 transition setting without failing trust checks", async () => {
  server();
  repo.write(".harness/config.json", '{"hooks":{"denyDeepPackageScripts":false}}');
  repo.write(
    ".oxlintrc.json",
    JSON.stringify({
      rules: {
        "od/no-process-env": [
          "error",
          { allowLauncherEnv: true, requireLauncherEnvParameter: false },
        ],
      },
    }),
  );
  const result = await runDoctor(repo.dir);
  expect(result.ok).toBe(true);
  expect(result.notes).toContainEqual(
    expect.stringMatching(/denyDeepPackageScripts.*deprecated.*0\.10/),
  );
  expect(result.notes).toContainEqual(
    expect.stringMatching(/requireLauncherEnvParameter.*deprecated.*0\.10/),
  );
});

it("keeps a malformed lint config advisory separate from a successful guardrail summary", async () => {
  server();
  repo.write(".oxlintrc.json", "{");
  const result = await runDoctor(repo.dir);
  expect(result.ok).toBe(true);
  expect(result.guardrails.length).toBeGreaterThan(0);
  expect(result.notes).toContain("Could not inspect .oxlintrc.json for launcher defaults.");
  expect(result.notes.join("\n")).not.toContain("Could not summarize guardrails");
});
