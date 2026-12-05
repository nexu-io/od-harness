import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

const script = path.resolve(import.meta.dirname, "../scripts/check-harness-bin.ts");
const harness = "@opendesignai/harness";
const bin = "node_modules/.bin/od-harness";

function check(target: string, name = harness, required = true) {
  const cwd = mkdtempSync(path.join(tmpdir(), "od-harness-bin-"));
  const installed = path.join(cwd, "node_modules", name);
  try {
    mkdirSync(path.dirname(path.join(cwd, bin)), { recursive: true });
    mkdirSync(installed, { recursive: true });
    writeFileSync(
      path.join(installed, "package.json"),
      JSON.stringify({
        name: harness,
        bin: { "od-harness": "cli.mjs" },
      }),
    );
    writeFileSync(path.join(installed, "cli.mjs"), "#!/usr/bin/env node\n", { mode: 0o755 });
    writeFileSync(path.join(installed, "other.mjs"), "#!/usr/bin/env node\n", { mode: 0o755 });
    writeFileSync(path.join(cwd, "external.mjs"), "#!/usr/bin/env node\n", { mode: 0o755 });
    if (target === "wrapper") {
      writeFileSync(path.join(cwd, bin), "#!/bin/sh\n", { mode: 0o755 });
    } else if (target === "escaped-target") {
      rmSync(path.join(installed, "cli.mjs"));
      symlinkSync(path.join(cwd, "external.mjs"), path.join(installed, "cli.mjs"));
      symlinkSync(`../${name}/cli.mjs`, path.join(cwd, bin));
    } else if (target) {
      symlinkSync(target, path.join(cwd, bin));
    }
    const aliases = name === harness ? [] : [name];
    return spawnSync(process.execPath, [script, JSON.stringify(aliases), String(required)], {
      cwd,
      encoding: "utf8",
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

it("accepts the installed harness binary by real path", () => {
  const result = check(`../${harness}/cli.mjs`);
  expect(result.status, result.stderr).toBe(0);
});

it("accepts the installed binary of a validated harness alias", () => {
  const result = check("../alias/cli.mjs", "alias");
  expect(result.status, result.stderr).toBe(0);
});

it.each([
  "../../external.mjs",
  `../${harness}/other.mjs`,
  "../missing/cli.mjs",
  "wrapper",
  "escaped-target",
  "",
])("rejects an unverified harness bin target %j", (target) => {
  const result = check(target);
  expect(result.status, result.stderr).toBe(1);
  expect(result.stderr).toMatch(/^::error.*@opendesignai\/harness/m);
});

it("allows a missing bin when no built-in harness command will run", () => {
  const result = check("", harness, false);
  expect(result.status, result.stderr).toBe(0);
});
