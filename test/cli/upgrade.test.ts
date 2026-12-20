import { spawnSync } from "node:child_process";
import { copyFileSync, readFileSync, symlinkSync } from "node:fs";
import path from "node:path";
import { beforeEach, expect, it } from "vitest";
import { childEnv } from "../../src/cli/child-env.ts";
import { repo } from "./repo-fixture.ts";
import { run } from "./verify-fixture.ts";

const root = path.resolve(import.meta.dirname, "../..");
const harness = "@opendesignai/harness";
const version = "0.8.0-alpha.1";
const cli = "node_modules/@opendesignai/harness/dist/cli.mjs";
function manifest(tools: Record<string, string> = {}) {
  repo.write("package.json", JSON.stringify({ devDependencies: { [harness]: version, ...tools } }));
}

beforeEach(() => {
  repo.write(".gitignore", "node_modules/\n");
  manifest();
  repo.write(`node_modules/${harness}/package.json`, JSON.stringify({ name: harness, version }));
  repo.write(cli, "");
  copyFileSync(path.join(root, "dist/cli.mjs"), path.join(repo.dir, cli));
  for (const name of ["oxc-parser", "smol-toml", "semver", "yaml"]) {
    symlinkSync(
      path.join(root, "node_modules", name),
      path.join(repo.dir, "node_modules", name),
      "junction",
    );
  }
  repo.commit();
});

const installed = (...args: string[]) =>
  spawnSync(process.execPath, [cli, ...args], { cwd: repo.dir, encoding: "utf8" });
const doctor = (...args: string[]) => installed("doctor", "--upgrade", ...args);

it("checks only selected gates, distinguishes a CLI-only jscpd, and never imports it", () => {
  expect(doctor().status).toBe(0);
  repo.write(".harness/config.json", '{"verify":{"clones":true,"unused":true}}');
  const missing = doctor();
  expect(missing.status).toBe(1);
  expect(missing.stderr).toContain("jscpd@5.4.3");
  expect(missing.stderr).toContain("knip@6.50.0");
  repo.write(
    "node_modules/jscpd/package.json",
    '{"name":"jscpd","version":"5.4.2","bin":"cli.js"}',
  );
  repo.write("node_modules/jscpd/cli.js", 'throw new Error("unexpected load");');
  expect(doctor().stderr).toContain("found 5.4.2");
  expect(installed("clones", "--base", "HEAD").stderr).toContain("found 5.4.2");
  repo.write(
    "node_modules/jscpd/package.json",
    '{"name":"jscpd","version":"5.4.3","main":"cli.js"}',
  );
  manifest({ jscpd: "^5.4.3", knip: "6.50.0" });
  repo.write(
    "node_modules/knip/package.json",
    '{"name":"knip","version":"6.50.0","main":"bin/knip.js"}',
  );
  repo.write("node_modules/knip/bin/knip.js", 'throw new Error("unexpected load");');
  expect(doctor().stderr).toContain("jscpd@5.4.3");
  manifest({ jscpd: "catalog:", knip: "6.50.0" });
  repo.write("pnpm-workspace.yaml", "catalog:\n  jscpd: 5.4.3\n");
  const ok = doctor();
  expect(ok.status, ok.stderr).toBe(0);
});

it("checks knip with a BOM-prefixed project manifest", () => {
  manifest({ knip: "6.50.0" });
  repo.write("package.json", "\uFEFF" + readFileSync(path.join(repo.dir, "package.json"), "utf8"));
  symlinkSync(
    path.join(root, "node_modules/knip"),
    path.join(repo.dir, "node_modules/knip"),
    "junction",
  );
  const result = doctor("--unused");
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toBe("");
  expect(result.stdout).toContain("knip@6.50.0 is installed.");
});

it("uses the declared alias for a standalone unused check", () => {
  manifest({ knip: "5.0.0", "od-harness-knip": "npm:knip@6.50.0" });
  expect(doctor("--unused").stderr).toContain("od-harness-knip@npm:knip@6.50.0");
  const alias = "node_modules/od-harness-knip";
  repo.write(alias + "/bin/knip.js", 'throw new Error("unexpected load");');
  const pkg = (v: string) =>
    repo.write(
      alias + "/package.json",
      JSON.stringify({ name: "knip", version: v, main: "bin/knip.js" }),
    );
  pkg("6.49.0");
  expect(doctor("--unused").stderr).toContain("found 6.49.0");
  pkg("6.50.0");
  expect(doctor("--unused").status).toBe(0);
  expect(installed("doctor", "--unused").status).toBe(2);
});

it("skips agent setup for adopt-only projects and lists generated drift without writing", () => {
  repo.write(".codex/hooks.json", '{"hooks":{}}');
  const result = run(["doctor", "--upgrade"]);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("hooks.mode: enforce (default)");
  repo.write(".harness/config.json", '{"hooks":{"mode":"advisory"}}');
  expect(run(["init"]).status).toBe(0);
  const reference = ".agents/skills/od-pre-pr-review/references/contract-review.md";
  repo.write(reference, "old");
  repo.write(".codex/hooks.json", "{}");
  repo.commit();
  const drift = run(["doctor", "--upgrade"]);
  expect(drift.status).toBe(1);
  expect(drift.stdout).toContain("hooks.mode: advisory");
  expect(drift.stderr).toContain(reference);
  expect(drift.stderr).toContain(".codex/hooks.json");
  expect(drift.stdout + drift.stderr).toContain("/hooks");
  expect(repo.git("status", "--porcelain")).toBe("");
  expect(run(["init"]).status).toBe(0);
  const clean = run(["doctor", "--upgrade"]);
  expect(clean.status, clean.stderr).toBe(0);
});

it("reports the removed Codex push prompt as generated drift", () => {
  expect(run(["init"]).status).toBe(0);
  const rules = ".codex/rules/od-harness.rules";
  const current = readFileSync(path.join(repo.dir, rules), "utf8");
  repo.write(
    rules,
    `prefix_rule(
    pattern = ["git", "push"],
    decision = "prompt",
    justification = "Confirm the remote and branch before publishing commits.",
    match = ["git push", "git push origin feat/x", "git push -u origin HEAD"],
    not_match = ["git pull", "git -C sub push"],
)

${current}`,
  );
  const result = run(["doctor", "--upgrade"]);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(`${rules} differs from generated configuration`);
  expect(readFileSync(path.join(repo.dir, rules), "utf8")).not.toBe(current);
});

it.each([
  ".agents/skills/od-feature-intake/SKILL.md",
  ".claude/skills/od-feature-intake/SKILL.md",
  // A record that is not valid JSON makes init stop before it compares anything.
  ".harness/sandbox.generated.json",
])("warns about drift without failing when only %s remains", (file) => {
  repo.write(file, "old\n");
  repo.commit();
  const result = run(["doctor", "--upgrade"]);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toBe("");
  expect(result.stdout).not.toContain("No generated agent files detected");
  expect(result.stdout).toMatch(new RegExp(`Warning: .*${file.replaceAll(".", "\\.")}`));
  expect(result.stdout).toContain("Run od-harness init --check");
});

it("keeps failing on drift found through the original markers", () => {
  repo.write(".agents/skills/od-pre-pr-review/SKILL.md", "old\n");
  repo.write(".agents/skills/od-feature-intake/SKILL.md", "old\n");
  repo.commit();
  const result = run(["doctor", "--upgrade"]);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(".agents/skills/od-feature-intake/SKILL.md differs");
});

it("warns about unknown hooks keys in doctor --upgrade and init --check without failing", () => {
  repo.write(".harness/config.json", '{"hooks":{"denyDeepPackageScript":true,"a\\nb":1}}');
  repo.commit();
  const warning = "unknown key hooks.denyDeepPackageScript";
  const upgrade = run(["doctor", "--upgrade"]);
  expect(upgrade.status, upgrade.stderr).toBe(0);
  expect(upgrade.stdout).toContain(warning);
  expect(upgrade.stdout).toContain("unknown key hooks.a\\u000ab,");
  expect(run(["init"]).status).toBe(0);
  repo.write(".github/CODEOWNERS", "* @owner\n");
  repo.write(
    "package-lock.json",
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        [`node_modules/${harness}`]: {
          name: harness,
          version,
          resolved: `https://registry.npmjs.org/${harness}/-/harness-${version}.tgz`,
          integrity: "sha512-Zml4dHVyZQ==",
        },
      },
    }),
  );
  repo.commit();
  const check = run(["init", "--check"]);
  expect(check.status, check.stderr).toBe(0);
  expect(check.stdout).toContain(warning);
  expect(check.stderr).toBe("");
});

it("makes jscpd usage visible to unused through the documented verify script", () => {
  copyFileSync(
    path.join(root, "package.json"),
    path.join(repo.dir, "node_modules", harness, "package.json"),
  );
  repo.write("app.ts", "export const x=1;");
  repo.write("package.json", JSON.stringify({ devDependencies: { [harness]: "0.7.0-alpha.4" } }));
  const base = repo.commit();
  const tools = { jscpd: "5.4.3", knip: "6.50.0" };
  for (const name of Object.keys(tools))
    symlinkSync(
      path.join(root, "node_modules", name),
      path.join(repo.dir, "node_modules", name),
      "junction",
    );
  manifest(tools);
  const args = ["unused", "--base", base];
  expect(run(args).stderr).toContain("devDependencies jscpd");
  const guide = readFileSync(path.join(root, "docs/upgrading.md"), "utf8");
  const snippet = JSON.parse(guide.split("```json")[1]!.split("```")[0]!);
  repo.write(
    "package.json",
    JSON.stringify({ ...snippet, devDependencies: { [harness]: version, ...tools } }),
  );
  const ok = run(args);
  expect(ok.status, ok.stderr).toBe(0);
});

it("previews script and launcher changes without running scripts, plugins or modifying files", () => {
  const scripts = Object.fromEntries(
    Array.from({ length: 9 }, (_, i) => [
      "s" + i,
      i === 8 ? "touch should-not-run" : "npm run s" + (i + 1),
    ]),
  );
  repo.write(
    "packages/ui/package.json",
    JSON.stringify({ scripts: { ...scripts, loop: "npm run loop" } }),
  );
  repo.write("bad/package.json", "{");
  repo.write("desktop/src/start.ts", "const cfg = {};\nconst env = cfg.env ?? process.env;");
  repo.write("electron/skip.ts", "const env = cfg.env ?? process.env;");
  repo.write("web/start.ts", "const env = cfg.env ?? process.env;");
  const preset = "./node_modules/@opendesignai/harness/presets/node-runtime.json";
  const config = {
    extends: [preset],
    jsPlugins: ["./missing-plugin.js"],
    overrides: [{ files: ["electron/skip.ts"], rules: { "od/no-process-env": "off" } }],
  };
  repo.write(".oxlintrc.json", JSON.stringify(config).replace(/}$/, ", // launcher policy\n}"));
  repo.commit();
  const before = doctor();
  expect(before.status, before.stderr).toBe(1);
  expect(before.stderr).toContain('packages/ui/package.json (scripts["s0"])');
  expect(before.stderr).toContain("Split the chain or call an inspectable sub-script directly");
  expect(before.stderr).toContain("hooks.denyDeepPackageScripts=false");
  expect(before.stderr).toContain("desktop/src/start.ts:2 od/no-process-env");
  expect(before.stderr).toContain(
    "Move the env default into a function parameter or pass env explicitly",
  );
  expect(before.stderr).toContain("requireLauncherEnvParameter=false");
  expect(before.stderr).not.toMatch(/s1"|loop|skip.ts|web\/start/);
  expect(repo.git("status", "--porcelain")).toBe("");

  repo.write(".harness/config.json", '{"hooks":{"denyDeepPackageScripts":false}}');
  const split = doctor();
  expect(split.status).toBe(1);
  expect(split.stderr).not.toContain("pre-bash");
  expect(split.stderr).toContain("desktop/src/start.ts");
  repo.write(
    ".oxlintrc.json",
    JSON.stringify({
      ...config,
      overrides: [
        ...config.overrides,
        {
          files: ["desktop/src/**"],
          rules: {
            "od/no-process-env": [
              "error",
              { allowLauncherEnv: true, requireLauncherEnvParameter: false },
            ],
          },
        },
      ],
    }),
  );
  const after = doctor();
  expect(after.status, after.stderr).toBe(0);
  expect(after.stdout).toContain("hooks.denyDeepPackageScripts: false is deprecated");
  expect(after.stdout).toContain("requireLauncherEnvParameter: false is deprecated");
  expect(after.stdout).toContain("no earlier than 0.10");
  expect(after.stdout).toContain("desktop/src/start.ts:2");
  expect(after.stdout).toContain('scripts["s0"]');
});

it("checks custom launcher overrides, lexical shadowing and multiline defaults", () => {
  repo.write(
    ".oxlintrc.json",
    JSON.stringify({
      ignorePatterns: ["bin/ignored.ts"],
      overrides: [
        {
          files: ["bin/**"],
          rules: { "od/no-process-env": ["error", { allowLauncherEnv: true }] },
        },
      ],
    }),
  );
  repo.write("bin/ignored.ts", "const env = get().env ?? process.env;");
  repo.write(
    "bin/pass.ts",
    [
      "function run(o = {}) { const env = o.env ?? process.env; }",
      "const start = ({o}) => { const env = o.env ?? process.env; };",
      "function other(process) { const env = get().env ?? process.env; }",
      "function inject(env = process.env, path = process.env.PATH) {}",
      "spawn(app, {env: process.env});",
      "// const env = options.env ?? process.env;",
    ].join("\n"),
  );
  expect(doctor().status).toBe(0);
  repo.write(
    "bin/start.ts",
    [
      "import p from 'node:process';",
      "function run(o) { { const o = {}; const env = o.env ?? process.env; } }",
      "function start(o) { return () => { const env = o.env ?? process.env; }; }",
      "const env = get()['env'] ??",
      "  p.env;",
    ].join("\n"),
  );
  const result = doctor();
  expect(result.status, result.stderr).toBe(1);
  expect(result.stderr.match(/bin\/start.ts:\d/g)).toEqual([
    "bin/start.ts:2",
    "bin/start.ts:3",
    "bin/start.ts:5",
  ]);
});

it("applies Oxlint directory ignores to tracked launcher files at component boundaries", () => {
  repo.write(
    ".oxlintrc.json",
    JSON.stringify({
      extends: ["./node_modules/@opendesignai/harness/presets/node-runtime.json"],
      ignorePatterns: ["legacy", "vendor/", "/generated", "sub/path", "**/dist/**"],
      overrides: [
        {
          files: ["custom/**"],
          rules: { "od/no-process-env": ["error", { allowLauncherEnv: true }] },
        },
      ],
    }),
  );
  const source = "const cfg = {}; const env = cfg.env ?? process.env;";
  for (const file of [
    "legacy/desktop/src/a.ts",
    "vendor/electron/b.ts",
    "app/vendor/launchers/b.ts",
    "app/legacy/launchers/b.ts",
    "generated/electron/a.ts",
    "sub/path/electron/a.ts",
    "dist/launchers/a.ts",
  ])
    repo.write(file, source);
  repo.commit();
  const clean = doctor();
  expect(clean.status, clean.stderr).toBe(0);
  for (const file of [
    "launchers/c.ts",
    "custom/d.ts",
    "notlegacy/electron/e.ts",
    "app/generated/electron/f.ts",
    "app/sub/path/electron/g.ts",
  ])
    repo.write(file, source);
  const result = doctor();
  expect(result.status).toBe(1);
  expect(result.stderr.match(/[\w/]+\.ts:1 od\/no-process-env/g)?.toSorted()).toEqual([
    "app/generated/electron/f.ts:1 od/no-process-env",
    "app/sub/path/electron/g.ts:1 od/no-process-env",
    "custom/d.ts:1 od/no-process-env",
    "launchers/c.ts:1 od/no-process-env",
    "notlegacy/electron/e.ts:1 od/no-process-env",
  ]);
});

it("recognizes wrapped process objects and string-named default imports without losing shadowing", () => {
  repo.write(
    ".oxlintrc.json",
    JSON.stringify({ extends: ["./node_modules/@opendesignai/harness/presets/node-runtime.json"] }),
  );
  repo.write(
    "electron/forms.ts",
    [
      'import { "default" as p, "other" as q } from "node:process";',
      "const cfg: any = {};",
      ...[
        "(process as any)",
        "process!",
        "(process satisfies unknown)",
        "(<any>process)",
        "(globalThis as any).process",
        "p",
        "q",
      ].map((obj) => "{ const env = cfg.env ?? " + obj + ".env; }"),
      "function shadow(process: any) { const env = cfg.env ?? (process as any).env; }",
      "function launch(cfg: any) { const env = cfg.env ?? (p as any).env; }",
    ].join("\n"),
  );
  const result = doctor();
  expect(result.status, result.stderr).toBe(1);
  expect(result.stderr.match(/forms\.ts:\d+/g)).toEqual(
    [3, 4, 5, 6, 7, 8].map((line) => "forms.ts:" + line),
  );
});

it("requires both the launch project and the linked checkout to opt out of script depth checks", () => {
  const config = ".harness/config.json";
  const off = '{"hooks":{"denyDeepPackageScripts":false}}';
  const scripts = Object.fromEntries(
    Array.from({ length: 9 }, (_, i) => ["s" + i, i === 8 ? "echo ok" : "npm run s" + (i + 1)]),
  );
  repo.write("package.json", JSON.stringify({ devDependencies: { [harness]: version }, scripts }));
  repo.write(config, "{}");
  repo.commit();
  const linked = path.join(repo.dir, "linked checkout");
  repo.git("worktree", "add", "-q", "--detach", linked, "HEAD");
  symlinkSync(path.join(repo.dir, "node_modules"), path.join(linked, "node_modules"), "junction");
  repo.write("linked checkout/" + config, off);
  const preview = (launch = "") =>
    spawnSync(process.execPath, [cli, "doctor", "--upgrade"], {
      cwd: linked,
      encoding: "utf8",
      env: childEnv({ CLAUDE_PROJECT_DIR: launch }),
    });
  for (const launch of [repo.dir, ""]) {
    const result = preview(launch);
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain('scripts["s0"]');
    expect(result.stderr).toContain("both the launch project and the active checkout");
    expect(result.stdout).not.toContain('scripts["s0"]');
  }
  const direct = preview(linked);
  expect(direct.status, direct.stderr).toBe(0);
  expect(direct.stdout).toContain('scripts["s0"]');
  repo.write(config, off);
  const both = preview(repo.dir);
  expect(both.status, both.stderr).toBe(0);
  expect(both.stdout).toContain('scripts["s0"]');
  repo.remove(config);
  const missing = preview(repo.dir);
  expect(missing.status).toBe(2);
  expect(missing.stderr).toContain("Tracked .harness/config.json is missing");
  repo.write(config, off);
  repo.remove("linked checkout/" + config);
  expect(preview().status).toBe(2);
});

it("ignores disabled launcher tuples and fails upgrade inspection on invalid lint JSON", () => {
  repo.write(
    ".oxlintrc.json",
    JSON.stringify({
      rules: {
        "od/no-process-env": [
          "off",
          { allowLauncherEnv: true, requireLauncherEnvParameter: false },
        ],
      },
    }),
  );
  repo.write("launcher.ts", "const env = cfg.env ?? process.env;");
  const disabled = doctor();
  expect(disabled.status, disabled.stderr).toBe(0);
  expect(disabled.stdout).not.toMatch(/deprecated|launcher\.ts/);
  repo.write(".oxlintrc.json", "{");
  const invalid = doctor();
  expect(invalid.status).toBe(2);
  expect(invalid.stderr).toContain("Could not inspect .oxlintrc.json for launcher defaults.");
});
