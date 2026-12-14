import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { ALL_AGENTS, evaluateEditTool, extractApplyPatchTargets } from "../../src/hook/index.ts";
import { Fixture } from "./cross-agent-harness.ts";

const sample = "ghp_" + "x".repeat(36);
const ctx = { agent: "cc", repoRoot: "/repo", cwd: "/repo" } as const;
const cases = [
  ["AWS", "AKIA" + "Z".repeat(16)],
  ["GitHub", sample],
  ["GitHub", "github_pat_" + "x".repeat(82)],
  ["npm", "npm_" + "x".repeat(36)],
  ["PEM", ["-----BEGIN", "OPENSSH", "PRIVATE", "KEY-----"].join(" ")],
  ["Slack", ["xoxb", "1".repeat(10), "2".repeat(10), "x".repeat(24)].join("-")],
  ["Cloudflare", "cfut_" + "x".repeat(46)],
  ["Cloudflare", "CF_API_TOKEN=\n" + "Z".repeat(40)],
  ["Cloudflare", "CLOUDFLARE_API_TOKEN=" + "X".repeat(40)],
] as const;
it("reports the line and format without disclosing the match", () => {
  for (const [kind, value] of cases) {
    const result = evaluateEditTool([{ path: "app", contentHint: "first\n" + value }], ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain(":2");
    expect(result.reason).toContain(kind);
    expect(result.reason.includes(value)).toBe(false);
  }
});
it("allows public headers, short prefixes, hashes and removals", () => {
  for (const value of [
    "-----BEGIN PUBLIC KEY-----",
    "ghp_example",
    "x".repeat(40),
    "npm_config",
    "AKIA_example",
  ]) {
    expect(evaluateEditTool([{ path: "app", contentHint: value }], ctx).decision).toBe("allow");
  }
  const patch = "--- a/app\n+++ b/app\n@@ -1 +1 @@\n-" + sample + "\n+safe";
  expect(evaluateEditTool(extractApplyPatchTargets(patch), ctx).decision).toBe("allow");
  expect(
    evaluateEditTool(
      extractApplyPatchTargets(patch + "\n--- a/b\n+++ b/b\n@@ -0,0 +1 @@\n+" + sample),
      ctx,
    ).reason,
  ).toContain('"b":1');
});
describe.each(ALL_AGENTS)(
  "gates %s insertions and Git pathspecs without logging values",
  (agent) => {
    let f: Fixture;
    beforeAll(() => {
      f = new Fixture();
      f.write(
        ".harness/config.json",
        JSON.stringify({ hooks: { secretIgnorePaths: ["fixtures/**"] } }),
      );
      f.write("fixtures/key", sample);
      f.write("src/new", "first\n" + sample);
      f.write("safe", "ordinary text");
      f.write(".gitignore", "node_modules/\nignored\n");
      f.write("-", sample);
      f.write("ignored", sample);
      f.git("add", "safe");
    });
    afterAll(() => f.dispose());
    for (const [id, call, expected] of [
      ["write", { file: "app", edit: { kind: "create", content: sample } }, "deny"],
      ["replace", { file: "app", edit: { kind: "replace", old: "a", new: sample } }, "deny"],
      ["remove", { file: "app", edit: { kind: "replace", old: sample, new: "a" } }, "allow"],
      ["fixture", { file: "fixtures/key", edit: { kind: "create", content: sample } }, "allow"],
      ["select", { command: "git add safe fixtures" }, "allow"],
      ["subdir", { command: "git -C fixtures add -A" }, "deny"],
      ["tracked", { command: "git add src/example.ts" }, "allow"],
      ["dry", { command: "git add --dry-run src/new" }, "allow"],
      ["stage", { command: "git stage src/new" }, "deny"],
      ["dash", { command: "git add -" }, "deny"],
      ["edit", { command: "git add -e" }, "deny"],
      ["output", { command: "git diff --output=patch && git add patch" }, "deny"],
      ["show", { command: "git show --output log && git add log" }, "deny"],
      ["generator", { command: "node build.js && git add output" }, "deny"],
      ["worktree", { command: "git --work-tree=src add new" }, "deny"],
      ["update", { command: "git add -u" }, "allow"],
      ["all", { command: "git add -A" }, "deny"],
      ["env", { command: "env X=y git -C src add -- new" }, "deny"],
      ["eval", { command: "eval 'git add src'" }, "deny"],
      ["subshell", { command: "(git add -f ignored)" }, "deny"],
      ["here", { command: "bash <<'END'\ngit add .\nEND" }, "deny"],
      ["nested", { command: "bash -c 'git add src/new'" }, "deny"],
      ["dynamic", { command: 'git add "$FILE"' }, "deny"],
      ["stale", { command: "echo text > future && git add future" }, "deny"],
    ] as const) {
      it(id, async () => {
        const result = await f.observe(agent, {
          id,
          ...call,
          rule: "plaintext-secret",
          expect: { cc: expected, agy: expected, codex: expected },
        });
        expect(result.decision, id).toBe(expected);
        expect(JSON.stringify(result).includes(sample)).toBe(false);
        if (expected === "deny") expect(result.audit["ruleId"]).toBe("plaintext-secret");
      });
    }
    it("checks intent-to-add and restaged files", async () => {
      f.git("config", "diff.relative", "true");
      f.git("add", "-N", "src/new");
      for (const command of ["git add -u", "git add --update", "git -C src add -u new"]) {
        expect(
          (
            await f.observe(agent, {
              id: "ita",
              command,
              rule: "plaintext-secret",
              expect: { cc: "deny", agy: "deny", codex: "deny" },
            })
          ).decision,
        ).toBe("deny");
      }
      f.git("add", "src/new");
      expect(
        (
          await f.observe(agent, {
            id: "restage",
            command: "git add src/new",
            rule: "plaintext-secret",
            expect: { cc: "deny", agy: "deny", codex: "deny" },
          })
        ).decision,
      ).toBe("deny");
    });
  },
);

it("resolves Windows short names before applying repository exceptions", () => {
  const root = "C:/Users/runneradmin/repo";
  const context = {
    ...ctx,
    repoRoot: root,
    cwd: root,
    platform: "win32" as const,
    config: { secretIgnorePaths: ["fixtures/**"] },
    resolvePath: (file: string) => file.replace("RUNNER~1", "runneradmin"),
  };
  const edit = (path: string) =>
    evaluateEditTool([{ path, contentHint: sample }], context).decision;
  expect(edit("C:/Users/RUNNER~1/repo/fixtures/key")).toBe("allow");
  expect(edit("C:/Users/RUNNER~1/other/fixtures/key")).toBe("deny");
  expect(edit("C:/Users/RUNNER~1/repo/config/key")).toBe("deny");
});
