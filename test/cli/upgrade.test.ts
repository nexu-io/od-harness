import { spawnSync } from "node:child_process";
import { copyFileSync, readFileSync, symlinkSync } from "node:fs";
import path from "node:path";
import { beforeEach, expect, it } from "vitest";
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
