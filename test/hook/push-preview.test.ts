import { expect, it } from "vitest";
import { ALL_AGENTS, evaluateShellCommand } from "../../src/hook/index.ts";

it.each([
  ["-n --porcelain origin feature", "allow"],
  ["--porcelain -vnf origin feature", "allow"],
  ["--no-dry-run --dr origin feature", "allow"],
  ["origin feature --dry-run", "allow"],
  ["-n --follow-tags origin feature", "allow"],
  ["-n origin main", "allow"],
  ["-n origin tag v1", "allow"],
  ["-nooption origin feature", "allow"],
  ["-n -o --no-dry-run origin feature", "allow"],
  ["-n --no-verify origin feature", "deny"],
  ["--porcelain origin feature", "deny"],
  ["--dry-run=false origin feature", "deny"],
  ["--dry-run=true origin feature", "deny"],
  ["--dry-run= origin feature", "deny"],
  ["--dry-run --no-dry-run origin feature", "deny"],
  ["-vn --no-dr origin feature", "deny"],
  ["--push-option -n origin feature", "deny"],
  ["--pu --dry-run origin feature", "deny"],
  ["--repo -n origin feature", "deny"],
  ["-vo -n origin feature", "deny"],
  ["-von origin feature", "deny"],
  ["-- origin feature -n", "deny"],
  ["origin --end-of-options -n", "deny"],
  ["-n --end-of-options origin --no-dry-run", "allow"],
  ["origin feature -- --dry-run", "deny"],
  ['-n "$FLAGS" origin feature', "deny"],
  ['"$OPTION" -n origin feature', "deny"],
  ["-n origin feature && git push origin feature", "deny"],
])("R3-02 checks whether git push %s can publish a release tag", (args, expected) => {
  for (const agent of ALL_AGENTS) {
    const { verdict } = evaluateShellCommand("git push " + args, {
      agent,
      cwd: "/repo",
      repoRoot: "/repo",
      platform: "linux",
      resolveFollowedTags: () => [{ dstBranch: "refs/tags/v1", isTag: true }],
    });
    expect(verdict.decision, agent).toBe(expected);
  }
});
