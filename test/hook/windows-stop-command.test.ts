import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { childEnv } from "../../src/cli/child-env.ts";
import { HookIO } from "../../src/hook/runtime/io.ts";
import { windowsStopCommand } from "../../src/hook/runtime/windows-command.ts";

vi.mock("node:fs", { spy: true });
vi.mock("../../src/cli/child-env.ts", { spy: true });

describe("Windows Stop command resolution", () => {
  const cwd = "C:\\work";
  const env = { PATH: ";C:\\unusable;;C:\\bin;", PATHEXT: ".CMD;.EXE", SystemRoot: "C:\\Windows" };
  const file = statSync(import.meta.filename);

  beforeEach(() => {
    vi.mocked(statSync).mockClear().mockReturnValue(file);
    vi.mocked(childEnv).mockReturnValue(env);
  });

  afterEach(() => {
    vi.mocked(statSync).mockReset();
    vi.mocked(childEnv).mockReset();
  });

  it.each(["EACCES", "EPERM", "EINVAL", "ENOTDIR"])(
    "skips a PATH entry when stat fails with %s",
    (code) => {
      vi.mocked(statSync).mockImplementationOnce(() => {
        throw Object.assign(new Error("stat failed"), { code });
      });
      const command = windowsStopCommand(cwd, "capture", []);
      expect(command.args.at(-1)).toBe('""C:\\bin\\capture.cmd""');
      expect(statSync).toHaveBeenCalledTimes(2);
    },
  );

  it("searches PATH without an implicit current directory for bare commands", () => {
    const command = windowsStopCommand(cwd, "capture", []);
    expect(command.args.at(-1)).toBe('""C:\\unusable\\capture.cmd""');
    expect(statSync).toHaveBeenCalledExactlyOnceWith("C:\\unusable\\capture.cmd", {
      throwIfNoEntry: false,
    });
  });

  it.each([undefined, "Windows", "C:Windows", "\\Windows", "\\\\server\\share"])(
    "rejects SystemRoot %j without a drive-letter absolute path",
    (systemRoot) => {
      vi.mocked(childEnv).mockReturnValue({ ...env, SystemRoot: systemRoot });
      expect(() => windowsStopCommand(cwd, "capture", [])).toThrow(
        "require a drive-letter absolute SystemRoot",
      );
    },
  );

  it.each(["%", "!"])("rejects %s in the batch path", (character) => {
    expect(() => windowsStopCommand(cwd, ".\\tool" + character + ".cmd", [])).toThrow(
      "Windows Stop batch path contains",
    );
  });

  it("rejects batch command lines longer than 8191 characters", () => {
    const prefixLength = ["cmd.exe", ...windowsStopCommand(cwd, "capture", [""]).args].join(
      " ",
    ).length;
    const argument = "a".repeat(8191 - prefixLength);
    expect(
      ["cmd.exe", ...windowsStopCommand(cwd, "capture", [argument]).args].join(" "),
    ).toHaveLength(8191);
    expect(() => windowsStopCommand(cwd, "capture", [argument + "a"])).toThrow(
      "exceeds the cmd.exe command-line length limit",
    );
  });
});

describe.runIf(process.platform === "win32")("Windows Stop command", () => {
  let root: string;
  let bin: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "od-harness-windows-stop-"));
    bin = path.join(root, "bin & tools");
    mkdirSync(bin);
    const shim = `@"${process.execPath}" "%~dp0capture.mjs" %*\r\n`;
    writeFileSync(
      path.join(bin, "capture.cmd"),
      '@if exist "%~dp0capture.mjs" (\r\n' + shim + ")\r\n",
    );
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
      const args = [
        "plain",
        "two words",
        "",
        "left & right",
        "left | right",
        "a < b > c",
        "(left) & (right)",
        "a^b",
        "HEAD^",
        "café 日本語",
        "trailing \\",
      ];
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
