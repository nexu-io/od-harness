import { execFileSync } from "node:child_process";
import { chmodSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { decision, edit, invoke, root, standaloneVerify, stop, write } from "./runtime-fixture.ts";

// HookIO spawns git without a shell, so a git.cmd shim cannot intercept git.exe on Windows.
it
  .skipIf(process.platform === "win32")
  .each(
    (["cc", "codex", "agy"] as const).flatMap((agent) =>
      ["enforce", "advisory"].map((mode) => ({ agent, mode })),
    ),
  )(
  "retries unknown evidence scope on a cached $agent Stop check in $mode mode",
  ({ agent, mode }) => {
    const stopCommand = [
      process.execPath,
      "-e",
      'require("fs").appendFileSync("node_modules/count", "x")',
    ];
    const evidence = [{ id: "ui.png", kind: "screenshot", paths: ["src/**"], run: "exit 1" }];
    write(
      ".harness/config.json",
      JSON.stringify({
        hooks: { mode, stopCommand },
        verify: { lint: false, size: false, ratchet: false, evidence },
      }),
    );
    write("src/example.ts", "export const version = 2;\n");
    expect(invoke(agent, "post-tool", edit(agent)).status).toBe(0);
    const git = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    const shim = "node_modules/.bin/git";
    write(
      shim,
      `#!/bin/sh
case "$*" in
  *"--no-renames --name-only -z"*) echo private-detail >&2; exit 128 ;;
esac
exec "${git}" "$@"
`,
    );
    chmodSync(path.join(root, shim), 0o755);
    const fault = invoke(agent, "stop", stop(agent));
    expect(fault.status).toBe(0);
    const warning = agent === "agy" ? fault.stderr : fault.output["systemMessage"];
    expect(decision(fault)).toBe("allow");
    expect(warning).toContain("NOT VERIFIED: Runtime evidence scope is unknown");
    expect(warning).toContain("verify --quick --evidence");
    expect(JSON.stringify(fault)).not.toContain("private-detail");
    expect(standaloneVerify("--quick", "--skip", "lint-scope").status).toBe(2);
    rmSync(path.join(root, shim));
    const blocked = agent === "agy" ? "continue" : "block";
    for (const active of [false, true]) {
      const result = invoke(agent, "stop", stop(agent, active));
      expect(result.status).toBe(0);
      expect(decision(result)).toBe(mode === "enforce" ? blocked : "allow");
      const message =
        mode === "enforce"
          ? result.output["reason"]
          : agent === "agy"
            ? result.stderr
            : result.output["systemMessage"];
      expect(message).toContain("screenshot (ui.png)");
    }
    expect(readFileSync(path.join(root, "node_modules/count"), "utf8")).toBe("x");
  },
);
