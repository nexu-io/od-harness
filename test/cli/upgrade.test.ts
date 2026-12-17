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
