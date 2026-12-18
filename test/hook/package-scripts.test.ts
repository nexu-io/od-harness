import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readHarnessHooks } from "../../src/cli/config.ts";
import { worktreePolicy } from "../../src/hook/runtime/repository.ts";
import { evaluateShellCommand } from "../../src/hook/index.ts";
import * as io from "../../src/hook/runtime/io.ts";

let sandbox: string;
let root: string;

function write(file: string, contents: string): void {
  const target = path.join(root, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, contents);
}

function manifest(dir: string, scripts: Record<string, string>, name = "root"): void {
  write(path.join(dir, "package.json"), JSON.stringify({ name, scripts }));
}

function evaluate(command: string, cwd = root) {
  return evaluateShellCommand(command, { agent: "codex", repoRoot: root, cwd });
}

beforeEach(() => {
  sandbox = mkdtempSync(path.join(realpathSync.native(tmpdir()), "od-hook-scripts-"));
  root = path.join(sandbox, "repo");
  mkdirSync(root);
});

afterEach(() => rmSync(sandbox, { recursive: true, force: true }));

describe("package script policy", () => {
  it.each([
    ["npm run ship", "git-push-integration"],
    ["npm run-script ship", "git-push-integration"],
    ["pnpm run hide", "write-baseline"],
    ["pnpm run-script hide", "write-baseline"],
    ["pnpm hide", "write-baseline"],
    ["yarn hide", "write-baseline"],
    ["yarn run hide", "write-baseline"],
    ["bun run hide", "write-baseline"],
  ])("checks the script body for %s", (command, ruleId) => {
    manifest(".", { ship: "git push origin main", hide: "oxlint --suppress-all" });
    expect(evaluate(command).verdict).toMatchObject({ decision: "deny", ruleId });
  });

  it.each(["prebuild", "postbuild"])("checks the %s lifecycle script", (name) => {
    manifest(".", { build: "echo build", [name]: "oxlint --suppress-all" });
    expect(evaluate("npm run build").verdict.ruleId).toBe("write-baseline");
  });

  it.each([
    ["npm test", "test"],
    ["npm t", "test"],
    ["npm tst", "test"],
    ["npm start", "start"],
    ["npm stop", "stop"],
    ["npm restart", "restart"],
    ["pnpm test", "test"],
    ["pnpm t", "test"],
    ["pnpm tst", "test"],
    ["pnpm start", "start"],
    ["pnpm stop", "stop"],
    ["pnpm restart", "restart"],
    ["yarn test", "test"],
    ["yarn start", "start"],
    ["yarn stop", "stop"],
    ["yarn restart", "restart"],
  ])("checks the lifecycle shortcut %s", (command, name) => {
    manifest(".", { [name]: "git push origin main" });
    expect(evaluate(command)).toMatchObject({
      verdict: { decision: "deny", ruleId: "git-push-integration" },
      opaque: false,
    });
  });

  it.each(["npm test", "pnpm test", "yarn test"])(
    "checks pretest and posttest for %s",
    (command) => {
      manifest(".", {
        test: "echo ok",
        pretest: "git push origin main",
        posttest: "oxlint --suppress-all",
      });
      expect(evaluate(command).allVerdicts.map((verdict) => verdict.ruleId)).toEqual([
        "git-push-integration",
        "write-baseline",
      ]);
    },
  );

  it.each(["npm restart", "npm run restart", "pnpm restart"])(
    "checks stop and start when %s has no main script",
    (command) => {
      manifest(".", {
        stop: "echo stop",
        poststop: "git push origin main",
        start: "oxlint --suppress-all",
      });
      expect(evaluate(command).allVerdicts.map((verdict) => verdict.ruleId)).toEqual([
        "git-push-integration",
        "write-baseline",
      ]);
    },
  );

  it.each(["npm restart", "npm run restart"])(
    "checks the outer lifecycle around %s fallback",
    (command) => {
      manifest(".", {
        prerestart: "git push origin main",
        start: "echo start",
        postrestart: "oxlint --suppress-all",
      });
      expect(evaluate(command).allVerdicts.map((verdict) => verdict.ruleId)).toEqual([
        "git-push-integration",
        "write-baseline",
      ]);
    },
  );

  it("checks the stop and start lifecycle around an explicit pnpm restart body", () => {
    manifest(".", {
      stop: "echo stop",
      poststop: "git push origin main",
      restart: "echo restart",
      start: "oxlint --suppress-all",
    });
    expect(evaluate("pnpm restart").allVerdicts.map((verdict) => verdict.ruleId)).toEqual([
      "git-push-integration",
      "write-baseline",
    ]);
    expect(evaluate("pnpm run restart").verdict.decision).toBe("allow");
    expect(evaluate("npm restart").verdict.decision).toBe("allow");
  });

  it.each(["npm start", "pnpm start", "yarn start"])(
    "checks lifecycle hooks around the default server for %s",
    (command) => {
      manifest(".", { prestart: "git push origin main" });
      write("server.js", "");
      expect(evaluate(command).verdict.ruleId).toBe("git-push-integration");
    },
  );

  it.each([
    "cd packages/ui/src && npm run hide",
    "npm --prefix packages/ui run hide",
    "npm run hide --prefix=packages/ui",
    "pnpm -C packages/ui run hide",
    "pnpm --dir=packages/ui hide",
    "pnpm --filter @fixture/ui run hide",
    "pnpm --filter=./packages/ui hide",
    "pnpm --filter './packages/*' run hide",
    "pnpm --filter @fixture/other --filter @fixture/ui run hide",
  ])("uses the selected workspace package for %s", (command) => {
    write("pnpm-workspace.yaml", "packages: ['packages/*']\n");
    manifest(".", { hide: "echo root", lint: "echo root" });
    manifest("packages/other", { hide: "echo other" }, "@fixture/other");
    manifest("packages/ui", { hide: "npm run lint", lint: "oxlint --suppress-all" }, "@fixture/ui");
    write("packages/ui/src/index.js", "");
    expect(evaluate(command).verdict.ruleId).toBe("write-baseline");
  });

  it("tracks the script package as the working directory for writes", () => {
    manifest("packages/ui", { lint: "echo '{}' > ../../oxlint-suppressions.json" });
    expect(evaluate("npm --prefix packages/ui run lint").verdict.ruleId).toBe(
      "shell-write-protected",
    );
  });

  it("resolves filters in a workspace nested inside the repository", () => {
    write("nested/pnpm-workspace.yaml", "packages: ['packages/*']\n");
    manifest("nested", { hide: "echo workspace" });
    manifest("nested/packages/ui", { hide: "oxlint --suppress-all" }, "@fixture/ui");
    expect(
      evaluate("pnpm --filter @fixture/ui run hide", path.join(root, "nested")).verdict.ruleId,
    ).toBe("write-baseline");
  });

  it.each([
    ["npm -w packages/ui run ship", "git-push-integration"],
    ["npm --workspace=packages/ui run ship", "git-push-integration"],
    ["npm -w @fixture/ui run ship", "git-push-integration"],
    ["npm -ws run ship", "git-push-integration"],
    ["npm --workspaces run ship", "git-push-integration"],
    ["pnpm --filter '{packages/ui}' run hide", "write-baseline"],
    ["pnpm -r run hide", "write-baseline"],
    ["pnpm --recursive run hide", "write-baseline"],
    ["pnpm recursive run hide", "write-baseline"],
    ["pnpm m run hide", "write-baseline"],
    ["pnpm multi hide", "write-baseline"],
    ["pnpm -r hide", "write-baseline"],
    ["yarn workspace @fixture/ui hide", "write-baseline"],
    ["yarn workspace @fixture/ui run hide", "write-baseline"],
    ["yarn workspaces run hide", "write-baseline"],
    ["yarn workspaces foreach -A run hide", "write-baseline"],
    ["yarn workspaces foreach --include @fixture/ui -A run hide", "write-baseline"],
    ["pnpm -Cpackages/ui run hide", "write-baseline"],
    ["pnpm -F@fixture/ui run hide", "write-baseline"],
    ["bun --filter packages/ui run hide", "write-baseline"],
  ])("checks workspace member scripts for %s", (command, ruleId) => {
    write("pnpm-workspace.yaml", "packages: ['packages/*']\n");
    write(
      "package.json",
      JSON.stringify({
        workspaces: ["packages/*"],
        scripts: { ship: "echo safe", hide: "echo safe" },
      }),
    );
    manifest(
      "packages/ui",
      { ship: "git push origin main", hide: "oxlint --suppress-all" },
      "@fixture/ui",
    );
    expect(evaluate(command)).toMatchObject({
      verdict: { decision: "deny", ruleId },
      opaque: false,
    });
  });

  it.each(["-w", "--workspace-root"])("checks the pnpm workspace root for %s", (flag) => {
    write("nested/pnpm-workspace.yaml", "packages: ['packages/*']\n");
    manifest("nested", { ship: "git push origin main" });
    manifest("nested/packages/ui", { ship: "echo safe" }, "@fixture/ui");
    expect(
      evaluate(`pnpm ${flag} run ship`, path.join(root, "nested/packages/ui")).verdict.ruleId,
    ).toBe("git-push-integration");
  });

  it.each([
    ["npm -ws run hide", "allow"],
    ["npm -ws --include-workspace-root run hide", "deny"],
    ["pnpm -r run hide", "allow"],
    ["yarn workspaces run hide", "allow"],
    ["yarn workspaces foreach -A run hide", "deny"],
  ])("uses the selected scope for %s", (command, decision) => {
    write("pnpm-workspace.yaml", "packages: ['packages/*']\n");
    write(
      "package.json",
      JSON.stringify({ workspaces: ["packages/*"], scripts: { hide: "oxlint --suppress-all" } }),
    );
    manifest("packages/ui", { hide: "echo safe" }, "@fixture/ui");
    expect(evaluate(command)).toMatchObject({ verdict: { decision }, opaque: false });
  });

  it.each([
    ["npm --script-shell /bin/sh run ship", "git-push-integration"],
    ["npm --color always run ship", "git-push-integration"],
    ["npm --color run ship", "git-push-integration"],
    ["pnpm --modules-dir node_modules run hide", "write-baseline"],
    ["pnpm --workspace-dir . run hide", "write-baseline"],
    ["pnpm --virtual-store-dir .pnpm run hide", "write-baseline"],
    ["pnpm --test-pattern tests run hide", "write-baseline"],
    ["pnpm --changed-files-ignore-pattern '*.md' run hide", "write-baseline"],
    ["pnpm --resume-from @fixture/ui run hide", "write-baseline"],
    ["npm --script-shell /bin/sh exec -- oxlint --suppress-all", "write-baseline"],
    ["pnpm --workspace-concurrency 1 exec -- oxlint --suppress-all", "write-baseline"],
    ["npm --future-option value run ship", "git-push-integration"],
    ["pnpm --future-option value run-script hide", "write-baseline"],
    ["yarn --future-option value run hide", "write-baseline"],
    ["bun --future-option value run hide", "write-baseline"],
  ])("checks scripts and wrappers after global options for %s", (command, ruleId) => {
    manifest(".", { ship: "git push origin main", hide: "oxlint --suppress-all" });
    expect(evaluate(command).verdict).toMatchObject({ decision: "deny", ruleId });
  });

  it("keeps checking commands after a recursive cycle", () => {
    manifest(".", { outer: "npm run inner", inner: "npm run outer; oxlint --suppress-all" });
    expect(evaluate("npm run outer")).toMatchObject({
      verdict: { ruleId: "write-baseline" },
      opaque: true,
    });
  });

  it("does not treat repeat invocations or the same script in another package as a cycle", () => {
    manifest(".", {
      build: "npm --prefix packages/ui run build; npm --prefix packages/ui run build",
    });
    manifest("packages/ui", { build: "echo build" });
    expect(evaluate("npm run build")).toMatchObject({
      verdict: { decision: "allow" },
      opaque: false,
    });
  });

  it("bounds deeply nested script expansion", () => {
    const scripts = Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => [`step${i}`, `npm run step${i + 1}`]),
    );
    manifest(".", { ...scripts, step12: "oxlint --suppress-all" });
    expect(evaluate("npm run step0").verdict.reason).toContain("nesting depth exceeded");
  });

  it("appends forwarded arguments to the last command in the main script", () => {
    manifest(".", { ship: "echo shipping; git push origin", preship: "echo before" });
    expect(evaluate("npm run ship -- main").verdict.ruleId).toBe("git-push-integration");
  });

  it("preserves forwarded argument boundaries and quoting", () => {
    manifest(".", { display: "echo", arguments: "sh -c 'git push origin \"$1\"' dummy" });
    expect(evaluate('npm run display -- "a\'b; git push origin main"').verdict.decision).toBe(
      "allow",
    );
    expect(evaluate("npm run arguments -- main").verdict.ruleId).toBe("git-push-integration");
  });

  it("removes pnpm's forwarded separator before binding positional arguments", () => {
    manifest(".", { arguments: "sh -c 'git push origin feature/safe \"$1\"' dummy" });
    expect(evaluate("pnpm run arguments -- main").verdict.ruleId).toBe("git-push-integration");
  });

  it.each(["pnpm", "yarn"])("also inspects %s versions that forward the separator", (manager) => {
    manifest(".", { arguments: "sh -c 'git push origin feature/safe \"$2\"' dummy" });
    expect(evaluate(`${manager} run arguments -- main`).verdict.ruleId).toBe(
      "git-push-integration",
    );
  });

  it.each([
    ["pnpm run ship -- --no-verify", "git-bypass-hooks", "deny", "deny"],
    ["pnpm run ship -- --force", "git-push-force", "ask", "allow-with-notice"],
    ["pnpm run ship -- -f", "git-push-force", "ask", "allow-with-notice"],
    ["pnpm run ship -- --all", "git-push-all", "deny", "deny"],
    ["pnpm ship -- --no-verify", "git-bypass-hooks", "deny", "deny"],
    ["pnpm run clean -- -rf .git", "local-destructive", "deny", "deny"],
    ["pnpm clean -- -rf node_modules", "disable-harness-rm-node-modules", "ask", "deny"],
  ])("checks options passed through pnpm for %s", (command, ruleId, cc, others) => {
    manifest(".", { ship: "git push origin feature/safe", clean: "rm" });
    for (const agent of ["cc", "codex", "agy"] as const) {
      const decision = agent === "cc" ? cc : others;
      expect(evaluateShellCommand(command, { agent, repoRoot: root, cwd: root })).toMatchObject({
        verdict: { decision },
        allVerdicts: expect.arrayContaining([expect.objectContaining({ ruleId })]),
        opaque: false,
      });
    }
  });

  it.each(["clean", "purge"])(
    "uses pnpm's built-in %s only without the matching script",
    (name) => {
      manifest(".", { [name === "clean" ? "purge" : "clean"]: "git status" });
      expect(evaluate(`pnpm ${name}`).verdict.ruleId).toBe("disable-harness-rm-node-modules");
      manifest(".", { [name]: "git status" });
      manifest("sub", {});
      expect(evaluate(`pnpm ${name} --dir sub`).verdict.ruleId).toBe(
        "disable-harness-rm-node-modules",
      );
      expect(evaluate(`pnpm ${name}`).verdict.decision).toBe("allow");
      manifest(".", { [name]: "git push origin main" });
      expect(evaluate(`pnpm ${name}`).verdict.ruleId).toBe("git-push-integration");
    },
  );

  it("does not interpret forwarded dynamic argument text as a second shell program", () => {
    manifest(".", { display: "echo" });
    expect(evaluate('npm run display -- "prefix$ARG"')).toMatchObject({
      verdict: { decision: "allow" },
      opaque: false,
    });
  });

  it("uses quoted script names as literal manifest keys", () => {
    manifest(".", { "ci:check $shell;v2": "oxlint --suppress-all" });
    expect(evaluate("npm run 'ci:check $shell;v2'").verdict.ruleId).toBe("write-baseline");
  });

  it("does not expand pnpm or yarn built-ins as implicit scripts", () => {
    manifest(".", { list: "oxlint --suppress-all", fund: "oxlint --suppress-all" });
    expect(evaluate("pnpm list; pnpm fund; yarn list")).toMatchObject({
      verdict: { decision: "allow" },
      opaque: false,
    });
    expect(evaluate("pnpm run list").verdict.ruleId).toBe("write-baseline");
  });

  it.each([
    "pnpm vitest run test/hook/git-push.test.ts",
    "pnpm oxfmt --check package.json",
    "pnpm oxlint .github/scripts/check.ts",
    "yarn vitest run test/hook/git-push.test.ts",
    "pnpm tsc --noEmit",
    "pnpm --silent vitest run test/hook/git-push.test.ts",
    "pnpm --future-flag vitest run test/hook/git-push.test.ts",
  ])("allows implicit binaries without a matching script for %s", (command) => {
    manifest(".", { check: "vitest run" });
    for (const agent of ["cc", "codex", "agy"] as const) {
      expect(evaluateShellCommand(command, { agent, repoRoot: root, cwd: root })).toMatchObject({
        verdict: { decision: "allow" },
        opaque: false,
      });
    }
  });

  it("still checks an implicit binary when no script matches", () => {
    manifest(".", {});
    expect(evaluate("pnpm oxlint --suppress-all")).toMatchObject({
      verdict: { decision: "deny", ruleId: "write-baseline" },
      opaque: false,
    });
  });

  it.each(['{"scripts": null}', '{"scripts": []}', '{"scripts": {"vitest": 42}}', "{"])(
    "keeps implicit commands opaque when script lookup is invalid in %s",
    (json) => {
      write("package.json", json);
      expect(evaluate("pnpm vitest run test/hook/git-push.test.ts").opaque).toBe(true);
    },
  );

  it.each([
    "npm run missing",
    "pnpm run missing",
    'npm run "$SCRIPT"',
    'pnpm run "$SCRIPT"',
    'yarn "$SCRIPT"',
  ])("passes unresolved script invocations through opaque policy for %s", (command) => {
    manifest(".", {});
    expect(evaluate(command)).toMatchObject({
      verdict: { decision: "allow", logNotice: expect.stringContaining("opaque") },
      opaque: true,
    });
  });

  it("uses the opaque keyword fallback when a manifest is malformed", () => {
    manifest(".", { build: "echo root" });
    write("bad/package.json", "{");
    expect(evaluate("cd bad && npm run build -- push").verdict).toMatchObject({
      ruleId: "opaque-ask",
      opaqueFallback: true,
    });
  });

  it("checks npm scripts in a manifest with a UTF-8 BOM", () => {
    write("package.json", '\uFEFF{"scripts":{"ship":"git push origin main"}}');
    expect(evaluate("npm run ship").verdict).toMatchObject({
      decision: "deny",
      ruleId: "git-push-integration",
    });
  });

  it("checks pnpm scripts after repeated leading UTF-8 BOMs", () => {
    write("package.json", '\uFEFF\uFEFF{"scripts":{"ship":"git push origin main"}}');
    expect(evaluate("pnpm run ship").verdict).toMatchObject({
      decision: "deny",
      ruleId: "git-push-integration",
    });
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0).each([
    ["pkg/*", "pkg/x"],
    ["pkg/*/*", "pkg/x/nested"],
    ["pkg/**/nested", "pkg/x/nested"],
  ])("denies recursive scripts when pkg/x is unreadable under %s", (pattern, member) => {
    write("pnpm-workspace.yaml", `packages: ['${pattern}']`);
    manifest(member, { ship: "git push origin main" }, "x");
    manifest(member.replace("pkg/x", "pkg/y"), { ship: "echo ok" }, "y");
    const dir = path.join(root, "pkg/x");
    chmodSync(dir, 0);
    try {
      expect(evaluate("pnpm -r run ship").verdict).toMatchObject({
        decision: "deny",
        ruleId: "opaque-deny",
      });
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  it.each([
    ["EIO", "echo ok", "opaque-deny"],
    ["EACCES", "echo ok", "opaque-deny"],
    ["ENOENT", "echo ok", "allow"],
    ["ENOTDIR", "echo ok", "allow"],
    ["ENOENT", "git push origin main", "git-push-integration"],
  ])("handles %s resolving one workspace member alongside %s", (code, ship, ruleId) => {
    write("pnpm-workspace.yaml", "packages: [pkg/*]");
    manifest("pkg/x", { ship: "git push origin main" }, "x");
    manifest("pkg/y", { ship }, "y");
    const resolve = realpathSync.native;
    const spy = vi.spyOn(realpathSync, "native").mockImplementation((target) => {
      if (target === path.join(root, "pkg/x")) {
        throw Object.assign(new Error("private diagnostic"), { code });
      }
      return resolve(target);
    });
    try {
      const { verdict } = evaluate("pnpm -r run ship");
      expect(spy).toHaveBeenCalledWith(path.join(root, "pkg/x"));
      expect(verdict.ruleId).toBe(ruleId);
      expect(verdict.reason).not.toContain("private diagnostic");
    } finally {
      spy.mockRestore();
    }
  });

  it("preserves workspace exclusions and ignores unrelated directories", () => {
    write("pnpm-workspace.yaml", "packages: ['pkg/**', '!pkg/excluded']");
    manifest("pkg/x", { ship: "echo ok" }, "x");
    manifest("pkg/excluded", { ship: "git push origin main" }, "excluded");
    manifest("pkg/node_modules/other", { ship: "git push origin main" }, "other");
    manifest("other", { ship: "git push origin main" }, "other");
    expect(evaluate("pnpm -r run ship")).toMatchObject({
      verdict: { decision: "allow" },
      opaque: false,
    });
  });

  it("keeps malformed workspace syntax on the opaque keyword path", () => {
    write("pnpm-workspace.yaml", "packages: [");
    expect(evaluate("pnpm -r run ship")).toMatchObject({
      verdict: { decision: "allow" },
      opaque: true,
    });
  });

  it.each([
    ["npm run ship", "package.json"],
    ["pnpm -r run ship", "pkg/x/package.json"],
    ["pnpm -r run ship", "pnpm-workspace.yaml"],
  ])("denies %s on EIO reading %s", (command, file) => {
    manifest(".", { ship: "git push origin main" });
    manifest("pkg/x", { ship: "git push origin main" }, "x");
    manifest("pkg/y", { ship: "echo ok" }, "y");
    write("pnpm-workspace.yaml", "packages: [pkg/*]");
    const read = io.readOptional;
    const spy = vi.spyOn(io, "readOptional").mockImplementation((target) => {
      if (target === path.join(root, file)) {
        throw Object.assign(new Error("private diagnostic"), { code: "EIO" });
      }
      return read(target);
    });
    try {
      const { verdict } = evaluate(command);
      expect(verdict).toMatchObject({ decision: "deny", ruleId: "opaque-deny" });
      expect(verdict.reason).not.toContain("private diagnostic");
    } finally {
      spy.mockRestore();
    }
  });

  it("denies a manifest the hook cannot read as a regular file", () => {
    mkdirSync(path.join(root, "package.json"));
    expect(evaluate("npm run lint").verdict).toMatchObject({
      decision: "deny",
      ruleId: "opaque-deny",
    });
  });

  it("stops manifest lookup at the repository root", () => {
    write("../package.json", JSON.stringify({ scripts: { ship: "git push origin main" } }));
    expect(evaluate("npm run ship")).toMatchObject({
      verdict: { decision: "allow" },
      opaque: true,
    });
  });
});

function chain(length: number, last: string): Record<string, string> {
  return Object.fromEntries(
    Array.from({ length }, (_, i) => [
      `step${i}`,
      i === length - 1 ? last : `npm run step${i + 1}`,
    ]),
  );
}

const run = (command: string, config = {}) =>
  evaluateShellCommand(command, { agent: "cc", repoRoot: root, cwd: root, config }).verdict;

describe("resolved package script depth", () => {
  const strict = { denyDeepPackageScripts: true };
  it.each(["cc", "codex", "agy"] as const)(
    "denies a truncated script by default unless explicitly disabled for %s",
    (agent) => {
      manifest(".", chain(12, "git push origin main"));
      const ctx = { agent, repoRoot: root, cwd: root };
      const command = "npm run step0";
      write(".harness/config.json", JSON.stringify({ hooks: { denyDeepPackageScripts: false } }));
      const legacy = evaluateShellCommand(command, { ...ctx, config: readHarnessHooks(root) });
      expect(legacy.verdict).toMatchObject({
        decision: "allow",
        logNotice: expect.stringContaining("nesting depth exceeded"),
      });
      const current = evaluateShellCommand(command, ctx);
      expect(current).toEqual(evaluateShellCommand(command, { ...ctx, config: strict }));
      expect(current.verdict).toMatchObject({
        ruleId: "script-depth-deny",
        decision: "deny",
        reason: expect.stringContaining("package script"),
      });
    },
  );

  it("inspects eight levels and denies the ninth even for harmless bodies", () => {
    manifest(".", chain(8, "echo ok"));
    expect(run("npm run step0").decision).toBe("allow");
    manifest(".", chain(8, "git push origin main"));
    expect(run("npm run step0").ruleId).toBe("git-push-integration");
    manifest(".", chain(9, "echo ok"));
    expect(run("npm run step0").decision).toBe("deny");
  });

  it("denies even a long test-only chain and allows a shorter entry point", () => {
    manifest(".", chain(12, "vitest run"));
    expect(run("npm run step0").reason).toContain("Shorten the chain");
    expect(run("npm run step4").decision).toBe("allow");
  });

  it.each(["pre", "post"])("counts %s scripts in a workspace", (phase) => {
    write("package.json", JSON.stringify({ workspaces: ["packages/*"] }));
    manifest(
      "packages/ui",
      { ...chain(8, "echo ok"), build: "echo build", [`${phase}build`]: "npm run step0" },
      "@fixture/ui",
    );
    expect(run("npm -w @fixture/ui run build").ruleId).toBe("script-depth-deny");
  });

  it.each(["sh -c 'echo ok'", "(echo ok)"])("counts nested shells in scripts (%s)", (last) => {
    manifest(".", chain(8, last));
    expect(run("npm run step0").decision).toBe("deny");
  });

  it("leaves unrelated shell depth, recursion and unresolved scripts on the keyword path", () => {
    manifest(".", { test: "echo ok", loop: "npm run loop" });
    write("bad/package.json", "{");
    for (const command of [
      `npm test && ${"( ".repeat(9)}echo ok${" )".repeat(9)}`,
      "npm run loop",
      "npm run missing",
      "cd bad && npm run build",
    ]) {
      expect(run(command)).toEqual(run(command, { denyDeepPackageScripts: false }));
      expect(run(command).decision).toBe("allow");
    }
  });

  it("preserves either checkout's stricter policy", () => {
    const off = { denyDeepPackageScripts: false };
    expect(worktreePolicy({}, off).denyDeepPackageScripts).toBe(true);
    expect(worktreePolicy(off, {}).denyDeepPackageScripts).toBe(true);
    expect(worktreePolicy(off, off).denyDeepPackageScripts).toBe(false);
    expect(worktreePolicy(strict, off).denyDeepPackageScripts).toBe(true);
    expect(worktreePolicy(off, strict).denyDeepPackageScripts).toBe(true);
  });

  it("rejects a non-boolean setting", () => {
    write(".harness/config.json", '{"hooks":{"denyDeepPackageScripts":"false"}}');
    expect(() => readHarnessHooks(root)).toThrow("hooks.denyDeepPackageScripts");
  });
});
