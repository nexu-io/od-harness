import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { main } from "../../src/cli/main.ts";
import { createRepo, type TempRepo } from "./repo.ts";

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

function check(): { status: number; findings: unknown } {
  const log = vi.mocked(console.log);
  log.mockClear();
  const status = main(["agents", "size", "--json"], repo.dir);
  return { status, findings: JSON.parse(log.mock.lastCall?.[0] ?? "null") };
}

it.each([
  { kind: "root", file: "AGENTS.md", bytes: 12_288, limit: 12_288 },
  { kind: "file", file: ".agents/skills/s/SKILL.md", bytes: 24_000, limit: 24_000 },
  { kind: "chain", file: "one/two/AGENTS.md", bytes: 8_672, limit: 28_672 },
])(
  "enforces the $kind limit at exactly the boundary and one byte over",
  ({ kind, file, bytes, limit }) => {
    if (kind === "chain") {
      repo.write("AGENTS.md", "x".repeat(10_000));
      repo.write("one/AGENTS.md", "x".repeat(10_000));
      repo.write("one/sibling/AGENTS.md", "x".repeat(8_672));
    }
    const exact = "é".repeat(bytes / 2);
    repo.write(file, exact);
    expect(check()).toEqual({ status: 0, findings: [] });
    repo.write(file, `${exact}x`);
    expect(check()).toEqual({
      status: 1,
      findings: [
        expect.objectContaining({ kind, file, bytes: limit + 1, limit, fix: expect.any(String) }),
      ],
    });
  },
);

it("replaces local imports and inlines recursively and terminates on cyclic or missing targets", () => {
  repo.write("AGENTS.md", "@parts/a.md\n");
  repo.write("parts/a.md", "@[rules](b.md)\n");
  const suffix = "\n@../AGENTS.md\n@missing.md\n";
  const remaining = 12_288 - Buffer.byteLength(suffix) - 2;
  repo.write("parts/b.md", `${"x".repeat(remaining)}${suffix}`);
  expect(check()).toEqual({ status: 0, findings: [] });
  repo.write("parts/b.md", `${"x".repeat(remaining + 1)}${suffix}`);
  expect(check()).toEqual({
    status: 1,
    findings: [expect.objectContaining({ kind: "root", bytes: 12_289, limit: 12_288 })],
  });
});

it("excludes adapter files from sizing, including imports into excluded paths", () => {
  repo.write("AGENTS.md", "@integrations/adapters/AGENTS.md\n");
  repo.write("integrations/adapters/AGENTS.md", "x".repeat(30_000));
  repo.write("integrations/adapters/CLAUDE.md", "x".repeat(30_000));
  repo.write(".harness/config.json", '{"agents":{"exclude":["integrations/adapters/**"]}}');
  expect(check()).toEqual({ status: 0, findings: [] });
});
