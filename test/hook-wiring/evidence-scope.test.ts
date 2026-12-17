import { execFileSync } from "node:child_process";
import { chmodSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { decision, edit, invoke, root, standaloneVerify, stop, write } from "./runtime-fixture.ts";

it.skipIf(process.platform === "win32").each(["enforce", "advisory"])(
  "retries unknown evidence scope on a cached Stop check in %s mode",
  (mode) => {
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
    invoke("cc", "post-tool", edit("cc"));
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
    const fault = invoke("cc", "stop", stop("cc"));
    expect(decision(fault)).toBe("allow");
    expect(fault.output["systemMessage"]).toContain(
      "NOT VERIFIED: Runtime evidence scope is unknown",
    );
    expect(fault.output["systemMessage"]).toContain("verify --quick --evidence");
    expect(fault.output["systemMessage"]).not.toContain("private-detail");
    expect(standaloneVerify("--quick", "--skip", "lint-scope").status).toBe(2);
    rmSync(path.join(root, shim));
    for (const active of [false, true]) {
      const result = invoke("cc", "stop", stop("cc", active));
      expect(decision(result)).toBe(mode === "enforce" ? "block" : "allow");
      expect(JSON.stringify(result.output)).toContain("screenshot (ui.png)");
    }
    expect(readFileSync(path.join(root, "node_modules/count"), "utf8")).toBe("x");
  },
);
