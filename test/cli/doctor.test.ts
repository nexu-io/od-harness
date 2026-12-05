import { chmodSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { childEnv } from "../../src/cli/child-env.ts";
import { runDoctor } from "../../src/cli/doctor.ts";
import { main } from "../../src/cli/main.ts";
import { createRepo, type TempRepo } from "./repo.ts";

const PACKAGE = "@opendesignai/harness";
const VERSION = "0.2.0-alpha.0";
const MANIFEST = `node_modules/${PACKAGE}/package.json`;
const HOOKS = ".codex/hooks.json";

let repo: TempRepo;

function server({ projectTrusted = true, trustStatus = "trusted", enabled = true } = {}): void {
  const cwd = realpathSync(repo.dir);
  const sourcePath = path.join(cwd, HOOKS);
  const hook = { source: "project", sourcePath, eventName: "preToolUse", trustStatus, enabled };
  const config = {
    layers: [
      { name: { type: "project" }, disabledReason: projectTrusted ? null : "project is disabled" },
    ],
  };
  const hooks = {
    data: [
      {
        cwd,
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

it("finds disabled project configuration separately from untrusted hooks", async () => {
  server({ projectTrusted: false });
  const result = await runDoctor(repo.dir);
  expect(result.ok).toBe(false);
  expect(result.errors).toEqual([expect.stringContaining("project configuration is disabled")]);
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
