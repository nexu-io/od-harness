import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HookIO } from "../../src/hook/runtime/io.ts";

describe.runIf(process.platform === "win32")("Windows Stop command", () => {
  let root: string;
  let bin: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "od-harness-windows-stop-"));
    bin = path.join(root, "bin & tools");
    mkdirSync(bin);
    const shim = `@"${process.execPath}" "%~dp0capture.mjs" %*\r\n`;
    writeFileSync(path.join(bin, "capture.cmd"), shim);
    writeFileSync(path.join(bin, "capture.bat"), shim);
    writeFileSync(
      path.join(bin, "capture.mjs"),
      [
        'import { writeFileSync } from "node:fs";',
        'writeFileSync("launched", "");',
        "process.stdout.write(JSON.stringify(process.argv.slice(2)));",
      ].join("\n"),
    );
    vi.stubEnv("PATH", `"${bin}";${path.dirname(process.execPath)}`);
    vi.stubEnv("PATHEXT", ".CMD;.BAT;.EXE;.COM");
    vi.stubEnv("OD_HARNESS_TEST_VALUE", "expanded");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it.each(["capture", "capture.bat", ".\\bin & tools\\capture.cmd"])(
    "passes argv literally through %s",
    async (command) => {
      const args = ["plain", "two words", "", "left & right", "left | right", "a^b", "trailing \\"];
      const result = await new HookIO(5_000).commandTail(root, command, args);
      expect(result).toEqual({ status: 0, output: JSON.stringify(args) });
    },
  );

  it.each([
    { name: "embedded quote", arg: 'a"b' },
    { name: "percent expansion", arg: "%OD_HARNESS_TEST_VALUE%" },
    { name: "delayed expansion", arg: "!OD_HARNESS_TEST_VALUE!" },
    { name: "CR/LF", arg: "first\r\nsecond" },
    { name: "NUL", arg: "a\0b" },
  ])("rejects $name before starting the shim", async ({ arg }) => {
    await expect(new HookIO(5_000).commandTail(root, "capture", ["ok", arg])).rejects.toThrow(
      "Windows Stop batch argument 2 contains",
    );
    expect(existsSync(path.join(root, "launched"))).toBe(false);
  });

  it("respects PATH and PATHEXT order and ignores unsupported script extensions", async () => {
    writeFileSync(path.join(bin, "capture.js"), "");
    writeFileSync(path.join(bin, "capture.bat"), "@exit /b 7\r\n");
    writeFileSync(path.join(path.dirname(bin), "capture.cmd"), "@exit /b 9\r\n");
    vi.stubEnv("PATH", `${bin};${root}`);
    vi.stubEnv("PATHEXT", ".JS;.BAT;.CMD");
    const result = await new HookIO(5_000).commandTail(root, "capture", []);
    expect(result).toEqual({ status: 7, output: "" });
  });

  it("passes shell characters to a native executable as argv", async () => {
    const args = ['a"b', "%OD_HARNESS_TEST_VALUE%", "a & b", "a | b", "a^b", "!a!"];
    const result = await new HookIO(5_000).commandTail(root, "node", [
      "-e",
      "process.stdout.write(JSON.stringify(process.argv.slice(1)))",
      "--",
      ...args,
    ]);
    expect(result).toEqual({ status: 0, output: JSON.stringify(args) });
  });
});
