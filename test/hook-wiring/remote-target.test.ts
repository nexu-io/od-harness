import { readdirSync } from "node:fs";
import { expect, it } from "vitest";
import { bash, decision, git, invoke, tmp } from "./runtime-fixture.ts";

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
