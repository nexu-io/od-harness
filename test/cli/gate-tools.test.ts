import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import { repo } from "./repo-fixture.ts";
import { cli, config, expectVerifyError, run, verify } from "./verify-fixture.ts";

it("does not even resolve gate peers during unrelated CLI commands", () => {
  repo.write(
    "guard.mjs",
    `
    import { registerHooks } from "node:module";
    registerHooks({
      resolve(name, context, next) {
        if (name === "jscpd" || name === "knip") throw new Error("unexpected lookup: " + name);
        return next(name, context);
      },
    });
  `,
  );
  repo.commit();
  const result = spawnSync(
    process.execPath,
    ["--import", "./guard.mjs", cli, "size", "--base", "HEAD"],
    {
      cwd: repo.dir,
      encoding: "utf8",
    },
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("od-harness size: OK");
});

it("only requires a declared knip alias when unused runs, including in verify", () => {
  repo.write(
    "package.json",
    JSON.stringify({ devDependencies: { "od-harness-knip": "npm:knip@6.50.0" } }),
  );
  config({ lint: false, ratchet: false });
  repo.commit();
  repo.commit("CI head");
  const args = ["--ci", "--base", "HEAD^", "--json"];
  expect(verify(args, 0).checks.map(({ id }) => id)).toEqual(["lint-scope", "size"]);
  config({ lint: false, ratchet: false, unused: true });
  expectVerifyError(args, "npm install -D -E od-harness-knip@npm:knip@6.50.0");
});

it("rejects a mismatched knip before running it and uses the pinned alias on both sides", () => {
  repo.write(
    "package.json",
    JSON.stringify({ devDependencies: { knip: "5.0.0", "od-harness-knip": "npm:knip@6.50.0" } }),
  );
  repo.write(".gitignore", "node_modules/\n");
  repo.commit();
  const dir = "node_modules/od-harness-knip";
  const manifest = (version: string) =>
    repo.write(`${dir}/package.json`, JSON.stringify({ name: "knip", main: "index.js", version }));
  repo.write(`${dir}/index.js`, 'throw new Error("do not import knip");');
  repo.write(
    `${dir}/bin/knip.js`,
    'console.log(JSON.stringify({issues:[{file:"a.ts",exports:[{name:"helper"}]}]}));',
  );
  manifest("5.0.0");
  const args = ["unused", "--base", "HEAD"];
  const mismatch = run(args);
  expect(mismatch.status).toBe(2);
  expect(mismatch.stderr).toContain("requires version 6.50.0 (found 5.0.0)");
  manifest("6.50.0");
  const result = run(args);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("1 findings, 0 new");
});
