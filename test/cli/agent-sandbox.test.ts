import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parse } from "smol-toml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CLAUDE_MARKER,
  checkClaudeSandboxPreconditions,
  claudePaths,
  claudeSandbox,
  codexPaths,
  parseSandboxRecord,
  SANDBOX_RECORD,
  sandboxPatterns,
  sandboxRecordFile,
} from "../../src/cli/agent-sandbox.ts";
import { CODEX_CONFIG, codexConfig } from "../../src/cli/codex-sandbox.ts";
import { readHarnessHooks } from "../../src/cli/config.ts";
import { runInit } from "../../src/cli/init.ts";
import { D_CLASS_PATTERNS } from "../../src/hook/paths.ts";
import { sandboxTempDirectories, stateDirectory } from "../../src/hook/runtime/state.ts";
import { createRepo, type TempRepo } from "./repo.ts";

const SKILLS = ["od-feature-intake", "od-pre-pr-review"];
const FILE = ".claude/settings.json";
const PATHS = claudePaths(SKILLS);
const CODEX_PATHS = codexPaths(SKILLS);
const tomlValue = (content: string) => JSON.parse(JSON.stringify(parse(content))) as unknown;

describe("sandbox paths", () => {
  it("derives the paths from the D-class patterns and denyFiles, without Git metadata", () => {
    expect(sandboxPatterns()).toEqual(
      D_CLASS_PATTERNS.filter((pattern) => pattern !== ".git" && !pattern.startsWith(".git/")),
    );
    expect(
      sandboxPatterns(["./policies/a.json", "/policies/b.json", "x/../policies/c.json", "../out"]),
    ).toEqual(expect.arrayContaining(["policies/a.json", "policies/b.json", "policies/c.json"]));
    expect(sandboxPatterns(["../out", ".git/info/x"])).toEqual(sandboxPatterns());
  });

  it("drops the root, drive-letter and UNC paths and Git metadata in any case", () => {
    expect(
      sandboxPatterns(["/", "", "./", "C:/team/a.json", "c:b.json", "//server/share/c.json"]),
    ).toEqual(sandboxPatterns());
    expect(sandboxPatterns(["\\\\server\\share\\d.json", ".GIT/config", ".Git"])).toEqual(
      sandboxPatterns(),
    );
    expect(codexPaths(SKILLS, ["/"])).not.toContain("");
  });

  it("expands only the bundled skill folders and keeps Codex to exact and folder paths", () => {
    expect(PATHS).toContain("./.agents/skills/od-pre-pr-review/**");
    expect(PATHS).not.toContain("./.agents/skills/od-*/**");
    const custom = claudePaths(SKILLS, ["team/skills/od-*/manifest.json", "./policies/f.json"]);
    expect(custom).toContain("./team/skills/od-*/manifest.json");
    expect(custom).toContain("./policies/f.json");
    expect(codexPaths(SKILLS, ["./policies/f.json", "team/skills/od-*/x"])).toContain(
      "policies/f.json",
    );
    expect(CODEX_PATHS).toContain(".claude/skills/od-feature-intake/**");
    expect(CODEX_PATHS).not.toContain("node_modules/@opendesignai/harness");
    for (const entry of CODEX_PATHS) {
      expect(entry.replace(/\/\*\*$/, ""), entry).not.toMatch(/[*?[\]{}]/);
      expect(entry, entry).not.toMatch(/^(\.\/|\/|\.\.)/);
    }
  });
});

describe("Claude Code sandbox merge", () => {
  const users: [string, Record<string, unknown> | undefined][] = [
    ["no sandbox settings", undefined],
    [
      "the same switches, an overlapping path and network rules",
      {
        enabled: true,
        allowUnsandboxedCommands: false,
        filesystem: {
          denyWrite: ["./oxlint-suppressions.json", "./private"],
          allowWrite: ["/x"],
        },
        network: { allowedDomains: ["example.com"] },
      },
    ],
    ["the opposite switches", { enabled: false, allowUnsandboxedCommands: true }],
  ];

  it.each(users)("merges into %s and restores it when turned off", (_name, user) => {
    const on = claudeSandbox(user, true, undefined, PATHS, FILE);
    const merged = on.value as {
      filesystem: { denyWrite: string[] };
    } & Record<string, unknown>;
    expect(merged).toMatchObject({
      enabled: true,
      allowUnsandboxedCommands: false,
    });
    expect(merged.filesystem.denyWrite).toEqual(expect.arrayContaining(PATHS));
    if (user?.["network"]) expect(merged["network"]).toEqual(user["network"]);
    // An overlapping path was the user's, so the record leaves it out.
    expect(on.record?.denyWrite.includes("./oxlint-suppressions.json")).toBe(
      !JSON.stringify(user ?? {}).includes("./oxlint-suppressions.json"),
    );
    // Running again changes nothing.
    expect(claudeSandbox(merged, true, on.record, PATHS, FILE)).toEqual(on);
    expect(claudeSandbox(merged, false, on.record, PATHS, FILE)).toEqual({
      value: user,
      record: undefined,
    });
  });

  it("refreshes the paths it added when the D-class list changes", () => {
    const first = claudeSandbox(
      { filesystem: { denyWrite: ["./mine"] } },
      true,
      undefined,
      ["./old", "./kept"],
      FILE,
    );
    const second = claudeSandbox(first.value, true, first.record, ["./kept", "./new"], FILE);
    expect(second.value).toMatchObject({
      filesystem: {
        denyWrite: [
          "./mine",
          expect.stringMatching(
            new RegExp(`^${CLAUDE_MARKER.replaceAll(".", "\\.")}[0-9a-f]{16}$`),
          ),
          "./kept",
          "./new",
        ],
      },
    });
    expect(second.record?.denyWrite).toEqual(["./kept", "./new"]);
    expect(claudeSandbox(second.value, false, second.record, [], FILE).value).toEqual({
      filesystem: { denyWrite: ["./mine"] },
    });
  });

  it.each([null, false, [], "x"])("leaves a sandbox value of %j alone while off", (value) => {
    expect(claudeSandbox(value, false, undefined, PATHS, FILE)).toEqual({
      value,
      record: undefined,
    });
    expect(() => claudeSandbox(value, true, undefined, PATHS, FILE)).toThrow(
      "sandbox must be an object",
    );
  });

  it("keeps filesystem.disabled, which project settings cannot apply", () => {
    const on = claudeSandbox({ filesystem: { disabled: true } }, true, undefined, PATHS, FILE);
    expect(on.value).toMatchObject({ filesystem: { disabled: true } });
    expect(claudeSandbox(on.value, false, on.record, PATHS, FILE).value).toEqual({
      filesystem: { disabled: true },
    });
  });

  it("refuses settings that do not match the record", () => {
    const on = claudeSandbox(undefined, true, undefined, PATHS, FILE);
    // Generated settings without their record, and a record without generated settings.
    for (const enabled of [true, false]) {
      expect(() => claudeSandbox(on.value, enabled, undefined, PATHS, FILE)).toThrow(
        "does not match",
      );
      expect(() => claudeSandbox({ enabled: true }, enabled, on.record, PATHS, FILE)).toThrow(
        "does not match",
      );
    }
  });

  it("refuses a valid record from another commit", () => {
    const here = claudeSandbox({ enabled: false }, true, undefined, PATHS, FILE);
    const there = claudeSandbox({ enabled: true }, true, undefined, PATHS, FILE);
    for (const enabled of [true, false]) {
      expect(() => claudeSandbox(here.value, enabled, there.record, PATHS, FILE)).toThrow(
        "does not match",
      );
    }
  });

  it("treats only a full marker as its own and reserves the name", () => {
    const user = { filesystem: { denyWrite: ["./.od-harness-sandbox-preset-notes"] } };
    expect(claudeSandbox(user, false, undefined, PATHS, FILE).value).toBe(user);
    const on = claudeSandbox(user, true, undefined, PATHS, FILE);
    expect(claudeSandbox(on.value, false, on.record, PATHS, FILE).value).toEqual(user);
    expect(claudePaths(SKILLS, ["./.od-harness-sandbox-preset-0123456789abcdef"])).toEqual(PATHS);
  });

  it("refuses switches that are not booleans before recording them", () => {
    expect(() => claudeSandbox({ enabled: "no" }, true, undefined, PATHS, FILE)).toThrow(
      "sandbox.enabled must be true or false",
    );
  });

  it("notes local settings that turn the sandbox off and refuses disabled hooks", () => {
    const notes = checkClaudeSandboxPreconditions([
      [FILE, { sandbox: { enabled: false } }],
      [".claude/settings.local.json", { sandbox: { enabled: false } }],
      ["/main/.claude/settings.local.json", undefined],
    ]);
    expect(notes).toEqual([
      ".claude/settings.local.json turns the Claude Code sandbox off for this checkout; the hooks still apply.",
    ]);
    expect(() =>
      checkClaudeSandboxPreconditions([
        [FILE, {}],
        ["/main/.claude/settings.local.json", { disableAllHooks: true }],
      ]),
    ).toThrow("Remove disableAllHooks from /main/.claude/settings.local.json");
  });
});

describe("sandbox record", () => {
  const valid = sandboxRecordFile({
    claude: { denyWrite: ["./x"], previous: { enabled: false } },
    codex: { createdFile: true },
  });

  it("round-trips what init writes", () => {
    expect(parseSandboxRecord(valid)).toMatchObject({
      version: 2,
      codex: { createdFile: true },
    });
    expect(parseSandboxRecord(undefined)).toEqual({});
  });

  it.each([
    ["a newer version", { version: 3, codex: { createdFile: true } }],
    ["no agent", { version: 2 }],
    ["an unknown key", { version: 2, codex: { createdFile: true }, extra: 1 }],
    ["a string switch", { version: 2, claude: { denyWrite: [], previous: { enabled: "no" } } }],
    ["an unknown switch", { version: 2, claude: { denyWrite: [], previous: { x: true } } }],
    ["a path outside ./", { version: 2, claude: { denyWrite: ["/x"], previous: {} } }],
    ["a non-boolean createdFile", { version: 2, codex: { createdFile: "yes" } }],
  ])("refuses a record with %s", (_name, value) => {
    expect(() => parseSandboxRecord(JSON.stringify(value))).toThrow("is malformed");
  });

  it.each([undefined, 1])(
    "sends a pre-release record (version %s) back to its version",
    (version) => {
      expect(() =>
        parseSandboxRecord(JSON.stringify({ version, codex: { createdFile: true } })),
      ).toThrow("comes from a pre-release");
    },
  );

  it("tells the user to restore invalid JSON", () => {
    expect(() => parseSandboxRecord("{")).toThrow("Restore it");
  });
});

describe("Codex sandbox merge", () => {
  it("creates the file it owns and deletes it again", () => {
    const on = codexConfig(undefined, true, undefined, CODEX_PATHS);
    const content = on.content ?? "";
    expect(on.record).toEqual({ createdFile: true });
    expect(tomlValue(content)).toMatchObject({
      default_permissions: "od-harness",
      permissions: { "od-harness": { extends: ":workspace" } },
    });
    expect(codexConfig(content, true, on.record, CODEX_PATHS)).toEqual(on);
    expect(codexConfig(content, false, on.record, CODEX_PATHS).content).toBeUndefined();
  });

  it.each([
    ["an empty file", ""],
    ["whitespace and CRLF", "  \r\n\r\n"],
    [
      "comments, tables and CRLF",
      '# team settings\r\nmodel = "x"\r\n\r\n[mcp_servers.docs]\r\ncommand = "docs"\r\n',
    ],
    ["mixed line endings", '# a\nmodel = "x"\r\n'],
    [
      "a block marker inside a string",
      'developer_instructions = """\n# od-harness:begin sandbox (generated by od-harness init; do not edit)\n"""\n',
    ],
  ])("adds its block to a file with %s and restores the bytes", (_name, user) => {
    const on = codexConfig(user, true, undefined, CODEX_PATHS);
    const content = on.content ?? "";
    expect(on.record).toEqual({ createdFile: false });
    expect(content.endsWith(user)).toBe(true);
    expect(tomlValue(content)).toMatchObject({
      default_permissions: "od-harness",
    });
    expect(codexConfig(content, true, on.record, CODEX_PATHS).content).toBe(content);
    expect(codexConfig(content, false, on.record, CODEX_PATHS).content).toBe(user);
  });

  it("keeps the user's default permissions and says so", () => {
    const user = 'default_permissions = "team"\n\n[permissions.team]\nextends = ":read-only"\n';
    const on = codexConfig(user, true, undefined, CODEX_PATHS);
    expect(tomlValue(on.content ?? "")).toMatchObject({
      default_permissions: "team",
      permissions: { team: { extends: ":read-only" }, "od-harness": {} },
    });
    expect(on.notes.join("\n")).toContain('keeps default_permissions = "team"');
    expect(codexConfig(on.content ?? "", false, on.record, CODEX_PATHS).content).toBe(user);
  });

  it.each([
    [
      "its own od-harness profile",
      'permissions.od-harness.extends = ":read-only"\n',
      "already defines",
    ],
    ["a [permissions] table", '[permissions]\nteam.extends = ":read-only"\n', "as dotted keys"],
    ["invalid TOML", "a = \n", "not valid TOML"],
  ])("refuses a file with %s", (_name, user, message) => {
    expect(() => codexConfig(user, true, undefined, CODEX_PATHS)).toThrow(message);
    expect(codexConfig(user, false, undefined, CODEX_PATHS).content).toBeNull();
  });

  it("refuses edits inside its block, including keys of its own profile", () => {
    const on = codexConfig('model = "x"\n', true, undefined, CODEX_PATHS);
    const content = on.content ?? "";
    for (const line of [
      'model_reasoning = "high"',
      "permissions.od-harness.network.enabled = false",
    ]) {
      const edited = content.replace("# od-harness:end", `${line}\n# od-harness:end`);
      for (const enabled of [true, false]) {
        expect(() => codexConfig(edited, enabled, on.record, CODEX_PATHS)).toThrow("edits inside");
      }
    }
  });

  it.each([
    ["a key of its profile", "permissions.od-harness.network.enabled = false\n"],
    ["its profile as the default", 'default_permissions = "od-harness"\n'],
    ["a second block", ""],
    [
      "a profile that extends its profile",
      'default_permissions = "team"\npermissions.team.extends = "od-harness"\n',
    ],
    ["its default for a profile added later", 'permissions.team.extends = ":workspace"\n'],
  ])("keeps the block while the user's text below uses %s", (_name, below) => {
    const on = codexConfig("", true, undefined, CODEX_PATHS);
    const content = on.content ?? "";
    const user = below === "" ? content : below;
    expect(() => codexConfig(`${content}\n${user}`, false, on.record, CODEX_PATHS)).toThrow(
      "cannot load without the od-harness block",
    );
  });

  it("says which project profiles extend its profile", () => {
    const user = 'default_permissions = "team"\npermissions.team.extends = "od-harness"\n';
    const on = codexConfig(user, true, undefined, CODEX_PATHS);
    expect(on.notes.join("\n")).toContain("profiles that extend od-harness (team)");
  });

  it("says that a file selecting its profile gets workspace writes", () => {
    const user = 'default_permissions = "od-harness"\nsandbox_mode = "read-only"\n';
    const on = codexConfig(user, true, undefined, CODEX_PATHS);
    expect(on.notes.join("\n")).toContain("selects the od-harness profile");
    expect(tomlValue(on.content ?? "")).toMatchObject({ default_permissions: "od-harness" });
  });

  it("keeps the default it supplies while the user adds profiles without choosing one", () => {
    const on = codexConfig("", true, undefined, CODEX_PATHS);
    const added = `${on.content ?? ""}\n[permissions.team]\nextends = ":read-only"\n`;
    const refreshed = codexConfig(added, true, on.record, CODEX_PATHS);
    expect(refreshed.content).toBe(added);
    expect(refreshed.notes).toEqual([]);
    expect(() => codexConfig(added, false, on.record, CODEX_PATHS)).toThrow("cannot load");
    // With a sandbox_mode of their own the user's text loads without the block.
    const mode = `${on.content ?? ""}\nsandbox_mode = "read-only"\npermissions.team.extends = ":read-only"\n`;
    expect(codexConfig(mode, false, on.record, CODEX_PATHS).content).toBe(
      'sandbox_mode = "read-only"\npermissions.team.extends = ":read-only"\n',
    );
  });

  it("refuses a hand-added path in its block and a record from another commit", () => {
    const on = codexConfig("", true, undefined, CODEX_PATHS);
    const content = on.content ?? "";
    const added = content.replace(
      "# od-harness:end",
      'permissions.od-harness.filesystem.":workspace_roots"."team/notes.txt" = "read"\n# od-harness:end',
    );
    for (const enabled of [true, false]) {
      expect(() => codexConfig(added, enabled, on.record, CODEX_PATHS)).toThrow("was edited");
      // A valid record from a branch where init created the file.
      expect(() => codexConfig(content, enabled, { createdFile: true }, CODEX_PATHS)).toThrow(
        "comes from another commit",
      );
    }
    // A new path list from a newer package refreshes an intact block.
    const fewer = codexConfig(content, true, on.record, CODEX_PATHS.slice(1));
    expect(fewer.content).not.toBe(content);
    expect(codexConfig(fewer.content ?? "", false, fewer.record, []).content).toBe("");
  });

  it("refuses a block without its record and a record without its block", () => {
    const on = codexConfig("", true, undefined, CODEX_PATHS);
    for (const enabled of [true, false]) {
      expect(() => codexConfig(on.content ?? "", enabled, undefined, CODEX_PATHS)).toThrow(
        "does not match",
      );
      expect(() => codexConfig("", enabled, on.record, CODEX_PATHS)).toThrow("does not match");
    }
  });

  it.each([
    ["sandbox_mode", 'sandbox_mode = "read-only"\n'],
    ["its own default", 'default_permissions = ":read-only"\n'],
    ["its own profiles", '[permissions.team]\nextends = ":read-only"\n'],
  ])("keeps a project that sets %s on its permissions", (_name, user) => {
    const on = codexConfig(user, true, undefined, CODEX_PATHS);
    const value = tomlValue(on.content ?? "") as Record<string, unknown>;
    expect(value["sandbox_mode"]).toBe(
      (tomlValue(user) as Record<string, unknown>)["sandbox_mode"],
    );
    expect(value["default_permissions"]).not.toBe("od-harness");
    expect(on.notes.join("\n")).toContain("does not select the od-harness profile");
    expect(codexConfig(on.content ?? "", false, on.record, CODEX_PATHS).content).toBe(user);
  });

  it("keeps a byte order mark at the start of the file", () => {
    const user = '\uFEFFmodel = "x"\n';
    const on = codexConfig(user, true, undefined, CODEX_PATHS);
    expect(on.content?.startsWith("\uFEFF# od-harness:begin")).toBe(true);
    expect(codexConfig(on.content ?? "", true, on.record, CODEX_PATHS).content).toBe(on.content);
    expect(codexConfig(on.content ?? "", false, on.record, CODEX_PATHS).content).toBe(user);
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
  const exists = (file: string) => existsSync(path.join(repo.dir, file));
  const config = (sandbox: unknown, extra: Record<string, unknown> = {}) =>
    repo.write(".harness/config.json", JSON.stringify({ hooks: { sandbox, ...extra } }));

  it("merges into existing settings and restores them when turned off", () => {
    const sandbox = {
      enabled: true,
      allowUnsandboxedCommands: false,
      filesystem: { denyWrite: ["./oxlint-suppressions.json", "./private"] },
    };
    const codex = '# team\r\nmodel = "x"\r\n';
    repo.write(FILE, JSON.stringify({ sandbox }));
    repo.write(CODEX_CONFIG, codex);
    // Off: nothing of the user's changes, and the user's Codex file is not a generated file.
    runInit(repo.dir, false);
    expect(JSON.parse(read(FILE))["sandbox"]).toEqual(sandbox);
    expect(read(CODEX_CONFIG)).toBe(codex);
    expect(exists(SANDBOX_RECORD)).toBe(false);

    config(true);
    expect(runInit(repo.dir, false).notes).toEqual(
      expect.arrayContaining([`Wrote ${FILE}`, `Wrote ${CODEX_CONFIG}`, `Wrote ${SANDBOX_RECORD}`]),
    );
    const settings = JSON.parse(read(FILE)) as Record<string, unknown>;
    // Claude Code applies Edit denials to sandboxed commands, which would stop Git itself.
    const deny = (settings["permissions"] as { deny: string[] }).deny;
    expect(deny.filter((rule) => rule.startsWith("Edit(/.git"))).toEqual([]);
    expect(read(CODEX_CONFIG).endsWith(codex)).toBe(true);
    expect(runInit(repo.dir, false).notes).toEqual([]);

    config(false);
    expect(runInit(repo.dir, true).errors).toContain(
      `${SANDBOX_RECORD} is no longer generated. Run od-harness init.`,
    );
    runInit(repo.dir, false);
    const restored = JSON.parse(read(FILE)) as Record<string, unknown>;
    expect(restored["sandbox"]).toEqual(sandbox);
    expect(restored["permissions"]).toMatchObject({
      deny: expect.arrayContaining(["Edit(/.git/**)", "Edit(/.git)"]),
    });
    expect(read(CODEX_CONFIG)).toBe(codex);
    expect(exists(SANDBOX_RECORD)).toBe(false);
    expect(runInit(repo.dir, false).notes).toEqual([]);
  });

  it("creates and deletes the files it owns, per agent", () => {
    config(["claude"]);
    runInit(repo.dir, false);
    expect(JSON.parse(read(FILE))).toHaveProperty("sandbox");
    expect(exists(CODEX_CONFIG)).toBe(false);
    config(["codex"]);
    runInit(repo.dir, false);
    expect(JSON.parse(read(FILE))).not.toHaveProperty("sandbox");
    expect(read(CODEX_CONFIG)).toContain('default_permissions = "od-harness"');
    config(false);
    runInit(repo.dir, false);
    expect(exists(CODEX_CONFIG)).toBe(false);
    expect(exists(SANDBOX_RECORD)).toBe(false);
  });

  it("writes repository-relative Codex paths for denyFiles", () => {
    config(["codex"], { denyFiles: ["./policies/freeze.json"] });
    runInit(repo.dir, false);
    expect(read(CODEX_CONFIG)).toContain('":workspace_roots"."policies/freeze.json" = "read"');
  });

  it.each([FILE, ".claude/settings.local.json"])(
    "refuses the Claude Code sandbox while %s disables hooks, without writing",
    (file) => {
      repo.write(file, JSON.stringify({ disableAllHooks: true }));
      const before = exists(FILE) ? read(FILE) : undefined;
      config(true);
      expect(() => runInit(repo.dir, false)).toThrow("Remove disableAllHooks");
      expect(exists(FILE) ? read(FILE) : undefined).toBe(before);
      expect(exists(CODEX_CONFIG)).toBe(false);
    },
  );

  it.each(process.platform === "win32" ? ["file"] : ["file", "link"])(
    "refuses the Claude Code sandbox while the main checkout's local settings (%s) disable hooks",
    (kind) => {
      const local = path.join(repo.dir, ".claude/settings.local.json");
      if (kind === "file") {
        repo.write(".claude/settings.local.json", JSON.stringify({ disableAllHooks: true }));
      } else {
        repo.write("team/local.json", JSON.stringify({ disableAllHooks: true }));
        mkdirSync(path.dirname(local), { recursive: true });
        symlinkSync("../team/local.json", local);
      }
      // A global Git ignore may exclude local settings from the linked worktree.
      repo.git("add", "-f", ".claude/settings.local.json");
      repo.commit();
      const linked = `${repo.dir}-linked`;
      repo.git("worktree", "add", "-q", "--detach", linked);
      try {
        rmSync(path.join(linked, ".claude/settings.local.json"));
        mkdirSync(path.join(linked, ".harness"), { recursive: true });
        writeFileSync(
          path.join(linked, ".harness/config.json"),
          JSON.stringify({ hooks: { sandbox: ["claude"] } }),
        );
        expect(() => runInit(linked, false)).toThrow(`Remove disableAllHooks from ${local}`);
      } finally {
        repo.git("worktree", "remove", "--force", linked);
      }
    },
  );

  it("refuses to continue from a refresh that stopped between two files", () => {
    config(true, { denyFiles: ["./v1.txt"] });
    runInit(repo.dir, false);
    const record = read(SANDBOX_RECORD);
    config(true, { denyFiles: ["./v2.txt"] });
    runInit(repo.dir, false);
    // The settings were written, the record was not.
    repo.write(SANDBOX_RECORD, record);
    expect(() => runInit(repo.dir, false)).toThrow("does not match");
    config(false);
    expect(() => runInit(repo.dir, false)).toThrow("does not match");
  });

  it("refuses to rebuild a missing record and restores nothing on a guess", () => {
    config(true);
    runInit(repo.dir, false);
    const settings = read(FILE);
    rmSync(path.join(repo.dir, SANDBOX_RECORD));
    expect(() => runInit(repo.dir, false)).toThrow("does not match");
    config(false);
    expect(() => runInit(repo.dir, false)).toThrow("does not match");
    expect(read(FILE)).toBe(settings);
  });

  it.skipIf(process.platform === "win32")("leaves a linked Codex config alone while off", () => {
    repo.write("team/codex.toml", 'model = "x"\n');
    mkdirSync(path.join(repo.dir, ".codex"), { recursive: true });
    symlinkSync("../team/codex.toml", path.join(repo.dir, CODEX_CONFIG));
    expect(runInit(repo.dir, false).errors).toEqual([]);
    expect(read(CODEX_CONFIG)).toBe('model = "x"\n');
  });

  it("rejects an invalid option", () => {
    for (const value of ["yes", ["agy"], [true]]) {
      config(value);
      expect(() => readHarnessHooks(repo.dir), JSON.stringify(value)).toThrow(
        'hooks.sandbox must be a boolean or a list of "claude" and "codex"',
      );
    }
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

  it("lists only private sandbox directories of the current user", () => {
    const uid = process.getuid?.() ?? 0;
    vi.stubEnv("CLAUDE_CODE_TMPDIR", temp);
    mkdirSync(path.join(temp, `claude-${uid}`));
    chmodSync(path.join(temp, `claude-${uid}`), 0o777);
    const listed = sandboxTempDirectories();
    expect(listed).toContain(temp);
    expect(listed).not.toContain(path.join(temp, `claude-${uid}`));
    const dir = stateDirectory(true, temp);
    expect(dir.endsWith(`od-harness-${uid}`)).toBe(true);
    writeFileSync(path.join(dir, "probe"), "");
    expect(stateDirectory(false, temp)).toBe(dir);
  });
});
