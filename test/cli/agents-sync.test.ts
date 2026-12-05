import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runAgentsSync } from "../../src/cli/agents/sync.ts";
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

function read(file: string): string {
  return readFileSync(path.join(repo.dir, file), "utf8");
}

it("syncs a hashed block and adjacent stubs while preserving surrounding bytes", () => {
  const head = "\uFEFF# Project\r\n";
  const tail = "\r\nHandwritten introduction.\r\n\r\nEnd";
  repo.write("AGENTS.md", head + tail);
  repo.write("z/AGENTS.md", "# Z\n");
  repo.write("a/AGENTS.md", "# A\n");
  repo.write("package.json", '{"packageManager":"pnpm@12.26.0"}');
  repo.write(".harness/config.json", '{"verify":{"clones":true,"unused":false}}');
  repo.write(".gitignore", "ignored/\n");
  repo.write("ignored/AGENTS.md", "# Ignored\n");

  expect(main(["agents", "sync", "--check"], repo.dir)).toBe(1);
  expect(read("AGENTS.md")).toBe(head + tail);
  expect(main(["agents", "sync"], repo.dir)).toBe(0);
  const document = read("AGENTS.md");
  const block =
    /<!-- od-harness:begin v\S+ sha256=(\w{8}) -->\r\n(.*?)<!-- od-harness:end -->\r\n/s.exec(
      document,
    );
  expect(block?.[1]).toBe(
    createHash("sha256")
      .update(block?.[2] ?? "")
      .digest("hex")
      .slice(0, 8),
  );
  expect(document).toBe(`${head}\r\n${block?.[0]}${tail}`);
  expect(document).toContain("`pnpm verify --json`");
  expect(document).toContain("No new duplicated code. (clones)");
  expect(document).not.toContain("(unused)");
  expect(document).toContain("- `a/**`: `a/AGENTS.md`\r\n- `z/**`: `z/AGENTS.md`");
  expect(document).not.toContain("ignored/");
  expect(read("CLAUDE.md")).toBe("@AGENTS.md\r\n");
  expect(read("a/CLAUDE.md")).toBe("@AGENTS.md\n");
  expect(read("z/CLAUDE.md")).toBe("@AGENTS.md\n");
  expect(existsSync(path.join(repo.dir, ".agents/rules"))).toBe(false);
  expect(runAgentsSync({ cwd: repo.dir, check: false })).toMatchObject({
    ok: true,
    notes: [],
    bytes: Buffer.byteLength(block?.[0] ?? ""),
  });
  expect(main(["agents", "sync", "--check"], repo.dir)).toBe(0);

  const edited = document.replace("Never disable", "Always disable");
  repo.write("AGENTS.md", edited);
  expect(main(["agents", "sync", "--check"], repo.dir)).toBe(1);
  expect(read("AGENTS.md")).toBe(edited);
  expect(main(["agents", "sync"], repo.dir)).toBe(0);
  expect(read("AGENTS.md")).toBe(document);
});

it("checks rendered and existing block sizes in bytes and preserves hand-written stubs", () => {
  repo.write("AGENTS.md", "# Project\n");
  const directory = "\u89C4\u5219".repeat(30);
  repo.write(`${directory}/${directory}/AGENTS.md`, "# Scoped\n");
  const oversized = runAgentsSync({ cwd: repo.dir, check: false });
  expect(oversized.bytes).toBeGreaterThan(2_048);
  expect(oversized.errors[0]).toContain("limit 2048 B");
  expect(read("AGENTS.md")).toBe("# Project\n");
  repo.remove(`${directory}/${directory}/AGENTS.md`);

  repo.write("CLAUDE.md", "# Handwritten Claude instructions\n");
  expect(runAgentsSync({ cwd: repo.dir, check: false }).errors[0]).toContain(
    "Move existing instructions",
  );
  expect(read("CLAUDE.md")).toBe("# Handwritten Claude instructions\n");
  expect(read("AGENTS.md")).toBe("# Project\n");
  repo.remove("CLAUDE.md");

  const unpaired =
    "# Project\n\n<!-- od-harness:begin -->\nKeep this until the markers are repaired.\n";
  repo.write("AGENTS.md", unpaired);
  expect(runAgentsSync({ cwd: repo.dir, check: false }).errors[0]).toContain("Repair the markers");
  expect(read("AGENTS.md")).toBe(unpaired);
  expect(existsSync(path.join(repo.dir, "CLAUDE.md"))).toBe(false);

  repo.write("AGENTS.md", "# Project\n");
  expect(main(["agents", "sync"], repo.dir)).toBe(0);
  const synced = read("AGENTS.md");
  expect(synced).toContain("`npm run verify -- --json`");
  repo.write(
    "AGENTS.md",
    synced.replace("<!-- od-harness:end", `${"a".repeat(600)}\n<!-- od-harness:end`),
  );
  expect(runAgentsSync({ cwd: repo.dir, check: true }).errors[0]).toContain("limit 2048 B");
  expect(main(["agents", "sync"], repo.dir)).toBe(0);
  expect(read("AGENTS.md")).toBe(synced);
});
