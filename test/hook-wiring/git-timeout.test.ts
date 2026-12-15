import { spawnSync } from "node:child_process";
import { expect, it, vi } from "vitest";
import { HookIO } from "../../src/hook/runtime/io.ts";

vi.mock("node:child_process", { spy: true });

it("propagates a Git timeout even when the caller accepts exit 128 and sets an environment", () => {
  vi.mocked(spawnSync).mockReturnValueOnce({
    error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }),
    status: null,
    signal: "SIGKILL",
    pid: 1,
    output: [],
    stdout: "",
    stderr: "",
  });
  const io = new HookIO(4_000);
  expect(() => io.git(".", ["ls-remote"], 128, { env: { GIT_ALLOW_PROTOCOL: "file" } })).toThrow(
    "ETIMEDOUT",
  );
});
