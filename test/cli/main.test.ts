import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

describe("od-harness exit codes", () => {
  it("0 when checks pass, 1 when they fail", () => {
    repo.write("src/a.ts", lines(10));
    expect(main(["size"], repo.dir)).toBe(0);
    repo.write("src/a.ts", lines(801));
    expect(main(["size"], repo.dir)).toBe(1);
  });

  it("2 for usage errors", () => {
    repo.commit();
    expect(main(["ratchet"], repo.dir)).toBe(2);
    expect(main(["size", "--update", "--init"], repo.dir)).toBe(2);
    expect(main(["size", "--bogus"], repo.dir)).toBe(2);
    expect(main(["nope"], repo.dir)).toBe(2);
    expect(main(["help"], repo.dir)).toBe(0);
  });

  it("2 with a readable message, not a stack, for an invalid .harness/config.json", () => {
    repo.write(".harness/config.json", "{ size: ");
    expect(main(["size"], repo.dir)).toBe(2);
    const printed = vi
      .mocked(console.error)
      .mock.calls.map((c) => String(c[0]))
      .join("\n");
    expect(printed).toMatch(/^od-harness: \.harness\/config\.json is not valid JSON/);
    expect(printed).not.toMatch(/\n\s+at /);
  });

  it("prints failures on stderr for the agent", () => {
    repo.write("src/a.ts", lines(801));
    main(["size"], repo.dir);
    expect(console.error).toHaveBeenCalledWith("od-harness size: FAILED");
  });
});
