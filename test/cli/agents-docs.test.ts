import { afterEach, beforeEach, expect, it } from "vitest";
import { runAgentsDocs } from "../../src/cli/agents/docs.ts";
import { createRepo, type TempRepo } from "./repo.ts";

let repo: TempRepo;
beforeEach(() => {
  repo = createRepo();
});
afterEach(() => {
  repo.cleanup();
});

it("checks repository references and honors only configured exemptions", () => {
  repo.write("package.json", '{"scripts":{"root-check":"true"}}');
  repo.write("area/package.json", '{"scripts":{"area-check":"true"}}');
  repo.write(".gitignore", "generated/\n");
  repo.write(".harness/config.json", '{"agentsDocs":{"ignore":["skip-me.md"]}}');
  repo.write("area/src/kept.ts", "");
  repo.write("area/src/.kept.txt", "");
  repo.write("area/example (1).md", "");
  repo.write(
    "area/AGENTS.md",
    [
      "<!-- od-harness:begin v1.0.0 sha256=00000000 -->",
      "`managed-missing.ts`",
      "<!-- od-harness:end -->",
      "  ~~~~sh",
      "`fenced-missing.ts`",
      "  ~~~",
      "`still-fenced.ts`",
      "  ~~~~~",
      "`pnpm --filter example dev` `pnpm install` `pnpm area-check` `pnpm run root-check`",
      "`../area/src/kept.ts` `area/src/*.ts` `area/**/src/` `area/src/*.txt` `kept.ts` `src/missing.ts:20`",
      "`generated/file.ts` `generated/` `skip-me.md` `.ts` `.om-application`",
      "`--flag` `https://example.invalid/a` `path/to/file.ts` `foo/bar` `../../../thing`",
      "`<file>.ts` `{workspace}/file.ts` `$CONFIG` `src/\u2026` `~/file.ts` `C:/file.ts`",
      "`origin/main` `@scope/module` `node:fs` `pkg@1.2.3` `ENV_VAR` `od/*`",
      "`feature/motion` `oxlint-suppressions.json` `od/no-raw-fetch` `od/absent`",
      "[relative](src/kept.ts#section) [root](/area/src/kept.ts) [encoded](example%20%281%29.md)",
      '[angle](<example (1).md> "title") [local](#heading) [external](https://example.invalid)',
      "@[inline](missing.md) @missing-import.md <!-- agents-docs:ignore -->",
      "[guide]: src/kept.ts",
      "[unknown]: missing-ref.md",
      "`area/src/*.md` ``missing-basename.md``",
    ].join("\n"),
  );
  repo.write("area/CLAUDE.md", "@AGENTS.md\n");
  repo.write(".claude/skills/example/SKILL.md", "`npm run root-check` `area/src/*.ts`\n");
  repo.stage("area/src/kept.ts", "area/src/.kept.txt");
  const result = runAgentsDocs({ cwd: repo.dir });
  expect(result.checked).toBe(3);
  expect(result.findings.map(({ line, kind, target }) => [line, kind, target])).toEqual([
    [9, "script", "pnpm run root-check"],
    [10, "path", "src/missing.ts:20"],
    [15, "rule", "od/absent"],
    [18, "link", "missing.md"],
    [18, "import", "missing-import.md"],
    [20, "link", "missing-ref.md"],
    [21, "path", "area/src/*.md"],
    [21, "path", "missing-basename.md"],
  ]);
  expect(result.ok).toBe(false);

  repo.remove("area/src/kept.ts");
  repo.write("area/src/untracked.ts", "");
  expect(runAgentsDocs({ cwd: repo.dir }).findings).toContainEqual(
    expect.objectContaining({
      target: "area/src/*.ts",
      message: "No tracked file matches this path.",
    }),
  );
});
