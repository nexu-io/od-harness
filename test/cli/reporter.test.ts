import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { main } from "../../src/cli/main.ts";
import { createRepo, lines, type TempRepo } from "./repo.ts";

let repo: TempRepo;
beforeEach(() => {
  repo = createRepo();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  repo.cleanup();
  vi.restoreAllMocks();
});

function report(): Record<string, unknown> {
  expect(console.error).not.toHaveBeenCalled();
  expect(console.log).toHaveBeenCalledTimes(1);
  return JSON.parse(String(vi.mocked(console.log).mock.lastCall?.[0])) as Record<string, unknown>;
}

function checkFindingSchema(value: unknown): void {
  expect(value).toBeTypeOf("object");
  const row = value as Record<string, unknown>;
  expect(Object.keys(row).toSorted()).toEqual(
    ["ruleId", "file", "line", "column", "message", "fix", "exemption", "docs", "isNew"].toSorted(),
  );
  for (const name of ["ruleId", "message", "fix", "exemption"]) {
    expect(row[name]).toEqual(expect.stringMatching(/\S/));
  }
  expect(row.docs).toEqual(expect.stringMatching(/^https:\/\//));
  if (row.file !== null) expect(row.file).toEqual(expect.stringMatching(/\S/));
  for (const coordinate of [row.line, row.column]) {
    if (coordinate !== null) {
      expect(Number.isInteger(coordinate) && Number(coordinate) >= 1).toBe(true);
    }
  }
  if (row.isNew !== null) expect(row.isNew).toBeTypeOf("boolean");
}

it.each([
  { name: "size", args: ["size"], rule: "size/over-budget", file: "src/large.ts" },
  {
    name: "ratchet",
    args: ["ratchet", "--base", "HEAD"],
    rule: "ratchet/size-entry-grew",
    file: "src/index.ts",
  },
  {
    name: "clones",
    args: ["clones", "--base", "HEAD"],
    rule: "clones/ignore-marker",
    file: "src/new.ts",
  },
  {
    name: "unused",
    args: ["unused", "--base", "HEAD"],
    rule: "unused/exports",
    file: "src/lib.ts",
  },
  {
    name: "baseline move",
    args: ["baseline", "move", "src/index.ts", "src/renamed.ts"],
    rule: "baseline-move/source-exists",
    file: "src/index.ts",
  },
  {
    name: "verify",
    args: ["verify", "--quick", "--base", "HEAD"],
    rule: "size/over-budget",
    file: "src/large.ts",
  },
])("$name emits the Finding schema for violations", async ({ name, args, rule, file }) => {
  repo.write("package.json", '{"name":"fixture","type":"module","main":"src/index.ts"}');
  repo.write("src/index.ts", 'import { used } from "./lib.ts";\nconsole.log(used);\n');
  repo.write("src/lib.ts", "export const used = 2;\n");
  repo.write("src/long.ts", lines(70));
  repo.write(".harness/size-baseline.json", '{"files":{"src/index.ts":801}}');
  repo.commit();

  if (name === "ratchet") {
    repo.write(".harness/size-baseline.json", '{"files":{"src/index.ts":802}}');
  } else if (name === "clones") {
    repo.write("src/new.ts", "// jscpd:ignore-start\nexport const change = 1;\n");
  } else if (name === "unused") {
    repo.write("src/lib.ts", "export const used = 2;\nexport const unused = 3;\n");
  } else if (name !== "baseline move") {
    repo.write("src/large.ts", lines(801));
  }

  expect(await main([...args, "--format", "json"], repo.dir)).toBe(1);
  const json = report();
  expect(json).toMatchObject({ version: 1, command: name, ok: false, exitCode: 1 });
  const findings =
    name === "verify"
      ? (json.checks as { findings: unknown[] }[]).flatMap((check) => check.findings)
      : (json.findings as unknown[]);
  expect(findings).toEqual(
    expect.arrayContaining([expect.objectContaining({ ruleId: rule, file })]),
  );
  for (const item of findings) checkFindingSchema(item);
});

it("emits an actionable Finding on an invocation error", () => {
  expect(main(["ratchet", "--base", "missing", "--format=json"], repo.dir)).toBe(2);
  const json = report();
  expect(json).toMatchObject({ command: "ratchet", exitCode: 2 });
  const [item] = json.findings as unknown[];
  checkFindingSchema(item);
  expect(item).toMatchObject({ fix: expect.stringContaining("Fetch") });
});
