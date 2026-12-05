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
