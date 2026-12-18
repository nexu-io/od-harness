import { readdirSync } from "node:fs";
import { expect, it } from "vitest";
import { bash, decision, git, invoke, tmp, write } from "./runtime-fixture.ts";

it("H11 isolates a remote HEAD push from host branch changes", () => {
  const payload = bash("codex", "git push --no-follow-tags origin HEAD");
  git("branch", "feature");
  for (const branch of ["feature", "main"]) {
    git("switch", "-q", branch);
    for (const flag of [true, false, null, undefined]) {
      const result = invoke("codex", "pre-bash", { ...payload, tool_target_is_remote: flag });
      expect(result.status).toBe(0);
      expect(decision(result)).toBe(flag || branch === "main" ? "deny" : "allow");
      if (flag) expect(JSON.stringify(result.output)).toMatch(/remote/i);
    }
  }
});

it("H11 does not record host snapshots as evidence for remote commands", () => {
  const payload = { ...bash("codex", "git status"), tool_target_is_remote: true };
  const pre = invoke("codex", "pre-bash", payload);
  expect(pre.status).toBe(0);
  expect(decision(pre)).toBe("allow");
  const post = invoke("codex", "post-tool", payload);
  expect(post.status).toBe(0);
  expect(JSON.stringify(post.output)).toContain("NOT VERIFIED");
  expect(
    readdirSync(tmp, { encoding: "utf8", recursive: true }).some((file) =>
      /codex-.*\.json$/.test(file),
    ),
  ).toBe(false);
});

it("keeps the host notice after the remote PostToolUse warning", () => {
  // Only Codex sends the remote flag. Simulate a host notice at the repository
  // boundary until Codex has a native source of repository notices.
  const runtime = new URL("../../src/hook/runtime/index.ts", import.meta.url);
  const repository = new URL("./repository.ts", runtime);
  write(
    "node_modules/@opendesignai/harness/hook.mjs",
    `import { registerHooks } from "node:module";
    registerHooks({
      load(url, context, next) {
        if (url !== ${JSON.stringify(repository.href)}) return next(url, context);
        return { format: "module", shortCircuit: true, source: ${JSON.stringify(`
          export * from "${repository.href}?original";
          import { repositories as resolve } from "${repository.href}?original";
          export function repositories(...args) {
            return { ...resolve(...args), notice: "Host configuration notice." };
          }
        `)} };
      }
    });
    export const { runHook } = await import(${JSON.stringify(runtime.href)});`,
  );
  const post = invoke("codex", "post-tool", {
    ...bash("codex", "git status"),
    tool_target_is_remote: true,
  });
  expect(post.status).toBe(0);
  expect(post.output["systemMessage"]).toBe(
    "NOT VERIFIED: host checks cannot verify changes in a remote workspace.\nHost configuration notice.",
  );
});
