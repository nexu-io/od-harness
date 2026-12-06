import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { childEnv } from "../../src/cli/child-env.ts";
import { createRepo, type TempRepo } from "./repo.ts";

const cli = fileURLToPath(new URL("../../src/cli/index.ts", import.meta.url));

let repo: TempRepo;
beforeEach(() => {
  repo = createRepo();
});
afterEach(() => repo.cleanup());

function expectOutput(
  args: string[],
  status: number,
  stdout: string,
  stderr: string,
  actions = false,
): void {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: repo.dir,
    env: childEnv({ GITHUB_ACTIONS: String(actions) }),
  });
  expect(result.status).toBe(status);
  expect(result.stdout).toEqual(Buffer.from(stdout));
  expect(result.stderr).toEqual(Buffer.from(stderr));
}

it("matches lint-scope's original success message", () => {
  expectOutput(
    ["lint-scope"],
    0,
    "od-harness lint-scope: OK (no alternate lint configs or ignored tracked files)\n",
    "",
  );
});

it.each([false, true])("matches lint-scope's original errors with Actions=%s", (actions) => {
  const file = "sub%,.dir/.oxlintrc.json";
  repo.write(file, "{}");
  const violation =
    "Violation: The root .oxlintrc.json is the only allowed Oxlint configuration. " +
    "Fix: Remove this configuration and move any needed settings into the root .oxlintrc.json. " +
    "Exemption: Ask the repository owner to review a scoped override or ignorePatterns entry in the root .oxlintrc.json and document the reason. " +
    "Docs: https://github.com/nexu-io/od-harness/blob/main/docs/adopting.md#lint-scope";
  const annotation = actions
    ? `::error file=sub%25%2C.dir/.oxlintrc.json,line=1::${violation}\n`
    : "";
  expectOutput(
    ["lint-scope"],
    1,
    "",
    `od-harness lint-scope: FAILED\n  "${file}": ${violation}\n${annotation}`,
    actions,
  );
});

it("matches agents sync's original text for drift, updates and a clean check", () => {
  expectOutput(
    ["agents", "sync", "--check"],
    1,
    "",
    "od-harness agents sync: FAILED\n" +
      "  AGENTS.md: Managed block is missing. Run od-harness agents sync.\n" +
      "  CLAUDE.md: Expected the generated @AGENTS.md stub. Run od-harness agents sync.\n",
    true,
  );
  const ok = "od-harness agents sync: OK (1484 B managed block)\n";
  expectOutput(
    ["agents", "sync"],
    0,
    "od-harness agents sync: Updated AGENTS.md\nod-harness agents sync: Updated CLAUDE.md\n" + ok,
    "",
    true,
  );
  expectOutput(["agents", "sync", "--check"], 0, ok, "", true);
});
