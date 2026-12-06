import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { localStopVerify } from "../../src/hook/runtime/receipt.ts";

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "od-harness-receipt-command-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function scripts(values: Record<string, string>): void {
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ scripts: values }));
}

it.each([
  { command: ["od-harness", "verify"], mode: "default", base: undefined, skipLintScope: false },
  {
    command: ["pnpm", "exec", "od-harness", "verify", "--quick", "--json"],
    mode: "quick",
    base: undefined,
    skipLintScope: false,
  },
  {
    command: ["npx", "--no-install", "od-harness", "verify", "--base", "HEAD", "--skip=lint-scope"],
    mode: "default",
    base: "HEAD",
    skipLintScope: true,
  },
  { command: ["pnpm", "verify"], mode: "quick", base: "HEAD~1", skipLintScope: true },
  { command: ["pnpm", "run", "verify"], mode: "quick", base: "HEAD~1", skipLintScope: true },
])("recognizes $command", ({ command, ...expected }) => {
  scripts({ verify: 'od-harness verify --quick --base "HEAD~1" --skip lint-scope' });
  expect(localStopVerify(root, command)).toEqual(expected);
});

it.each([
  { command: ["npx", "od-harness", "verify"] },
  { command: ["npm", "run", "verify"] },
  { command: ["./od-harness", "verify"] },
  { command: ["pnpm", "-r", "exec", "od-harness", "verify"] },
  { command: ["pnpm", "verify", "--quick"] },
  { command: ["od-harness", "verify", "--ci", "--base", "HEAD"] },
  { command: ["od-harness", "verify", "--help"] },
  { command: ["od-harness", "verify", "--base"] },
  { command: ["od-harness", "verify", "--base="] },
  { command: ["od-harness", "verify", "--skip", "size"] },
  { command: ["od-harness", "verify", "--format", "unknown"] },
  { command: ["od-harness", "verify", "--format=text", "--json"] },
  { command: ["od-harness", "verify", "--unknown"] },
  { command: ["od-harness", "verify", ";", "echo"] },
])("leaves $command to the normal Stop path", ({ command }) => {
  scripts({ verify: "od-harness verify" });
  expect(localStopVerify(root, command)).toBeUndefined();
});

it.each([
  { verify: "od-harness verify && pnpm test" },
  { verify: "od-harness verify\npnpm test" },
  { verify: "od-harness verify --base $BASE" },
  { verify: "od-harness verify --base $(git rev-parse HEAD)" },
  { verify: "od-harness verify --base refs/heads/*" },
  { verify: "CI=true od-harness verify" },
  { verify: "od-harness verify > verify.log" },
  { verify: "pnpm exec od-harness verify" },
  { verify: "od-harness verify --ci --base HEAD" },
  { verify: "od-harness verify", preverify: "pnpm test" },
  { verify: "od-harness verify", postverify: "pnpm test" },
  { test: "od-harness verify" },
] satisfies Record<string, string>[])(
  "rejects package scripts with extra behavior or missing verify %j",
  (values) => {
    scripts(values);
    expect(localStopVerify(root, ["pnpm", "run", "verify"])).toBeUndefined();
  },
);

it("falls back when package.json is missing or invalid", () => {
  expect(localStopVerify(root, ["pnpm", "verify"])).toBeUndefined();
  writeFileSync(path.join(root, "package.json"), "{invalid JSON");
  expect(localStopVerify(root, ["pnpm", "verify"])).toBeUndefined();
});
