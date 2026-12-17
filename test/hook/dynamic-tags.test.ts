import { expect, it } from "vitest";
import { ALL_AGENTS, evaluateShellCommand } from "../../src/hook/index.ts";
import { ALLOW_ALL, ASK_NOTICE, DENY_ALL } from "./rules-matrix-edits.ts";

it.each([
  ['git tag -m"$MSG" -f v1.0.0', DENY_ALL],
  ['git tag -a -m"$MSG" -f v1.0.0', DENY_ALL],
  ['git tag -am"$MSG" -f v1.0.0', DENY_ALL],
  ['git tag -u"$KEY" -f v1.0.0', DENY_ALL],
  ['git tag -F"$FILE" -f v1.0.0', DENY_ALL],
  ['git tag -m"$MSG" -f "$TAG"', DENY_ALL],
  ['git tag -am"$MSG" -f "$TAG"', DENY_ALL],
  ['git tag -fam "release notes" v1.0.0', DENY_ALL],
  ['git tag -f -am "release notes" v1.0.0', DENY_ALL],
  ["git tag -faF notes.txt v1.0.0", DENY_ALL],
  ["git tag -fau key@example.invalid v1.0.0", DENY_ALL],
  ['git tag -f --trailer "Signed-off-by: Alice" v1.0.0', DENY_ALL],
  ['git tag -f --trail "Signed-off-by: Alice" v1.0.0', DENY_ALL],
  ['git tag -fam "release notes" "$TAG"', DENY_ALL],
  ['git tag -fam "$MSG" dev', ALLOW_ALL],
  ['git tag -f -am "$MSG" dev', ALLOW_ALL],
  ['git tag -fam "$MSG" "build-$N"', ALLOW_ALL],
  ['git tag -f --trailer "$TR" dev', ALLOW_ALL],
  ['git tag -f --trailer="$TR" "$TAG"', DENY_ALL],
  ["git tag -famnotes -- v1.0.0", DENY_ALL],
  ['git tag -am "--force" v1.0.0', ALLOW_ALL],
  ['git tag -am "df" v1.0.0', ALLOW_ALL],
  ["git tag -amdf v1.0.0", ALLOW_ALL],
  ['git tag -fam "$MSG" dev "$OBJECT"', ALLOW_ALL],
  ['gh release create -dn "$NOTES" "build-$N"', ALLOW_ALL],
  ['gh release create -dn "release notes" "$TAG"', DENY_ALL],
  ['gh release create -dn"$NOTES" "$TAG"', DENY_ALL],
  ['git push --no-follow-tags origin HEAD:v2/"$BRANCH"', ASK_NOTICE],
  ['git push --no-follow-tags origin refs/tags/"$SRC":v1/sub', DENY_ALL],
  ['git push --no-follow-tags origin refs/tags/x:v1/"$PART"', DENY_ALL],
  ['git push --no-follow-tags -fo"$OPT" origin pilot/demo', DENY_ALL],
  ['git push --no-follow-tags -o"$OPT" origin main', DENY_ALL],
  ['git push --no-follow-tags --signed="$MODE" origin tag "$TAG"', DENY_ALL],
  ["git push --no-follow-tags -oci.foo origin HEAD:refs/heads/topic", ALLOW_ALL],
  ['git tag --delete dev "$TAG"', DENY_ALL],
  ['git tag --force --message="$MSG" "$TAG" HEAD', DENY_ALL],
  ['git tag -fm"$MSG" "$TAG"', DENY_ALL],
  ['git tag -f "v$VERSION"', DENY_ALL],
  ['git tag -f dev "$COMMIT"', ALLOW_ALL],
  ['git tag -d "test-$VERSION"', ALLOW_ALL],
  ['git tag -l "$TAG"', ALLOW_ALL],
  ['gh --repo="$REPO" release create --notes="$NOTES" "$TAG"', DENY_ALL],
  ['gh release create -R "$REPO" --target="$SHA" "dev-$TAG"', ALLOW_ALL],
  ['gh release view "$TAG"', ALLOW_ALL],
  ['git push --no-follow-tags origin tag "$NAME"', DENY_ALL],
  ['git push --no-follow-tags origin tag "build-$NAME"', ASK_NOTICE],
  ['git push --no-follow-tags origin "$BRANCH"', ASK_NOTICE],
  ['git push --no-follow-tags origin HEAD:tags/"$TAG"', DENY_ALL],
  ['git push --no-follow-tags origin :"refs/tags/$TAG"', DENY_ALL],
  ['git push --no-follow-tags origin +tags/"$TAG"', DENY_ALL],
  ['git push --no-follow-tags origin refs/tags/build:"$TAG"', DENY_ALL],
  ['git push --no-follow-tags origin refs/tags/"$SRC":vNext', DENY_ALL],
  ['git push --no-follow-tags origin refs/tags/"$SRC":refs/heads/dev', ASK_NOTICE],
  ['git push --no-follow-tags origin HEAD:tags/test-"$TAG"', ASK_NOTICE],
  ['git push --no-follow-tags origin HEAD:dev HEAD:refs/tags/v"$TAG"', DENY_ALL],
  ['git push --no-follow-tags --repo="$REMOTE" origin tag "$TAG"', DENY_ALL],
  ["sh -c 'git push --no-follow-tags origin tag \"$TAG\"'", DENY_ALL],
] as const)("H04 classifies %s", (command, policy) => {
  for (const agent of ALL_AGENTS) {
    const { verdict } = evaluateShellCommand(command, {
      agent,
      cwd: "/repo",
      repoRoot: "/repo",
      platform: "linux",
    });
    expect(verdict.decision, agent).toBe(policy[agent]);
  }
});

it.each([
  ['git push "$REMOTE" HEAD:refs/heads/main', "git-push-integration"],
  ['git push --delete "$REMOTE" pilot/demo', "git-push-pilot-destructive"],
  ['git push --force-with-lease="$LEASE" origin pilot/demo', "git-push-pilot-destructive"],
  ['git push --follow-tags "$REMOTE" "$BRANCH"', "git-push-all"],
  ['git push "$REMOTE" tag "$TAG"', "publish-or-tag"],
])("H04 checks protected targets first in %s", (command, rule) => {
  const { verdict } = evaluateShellCommand(command, {
    agent: "cc",
    cwd: "/repo",
    repoRoot: "/repo",
    platform: "linux",
    resolveFollowedTags: () => {
      throw new Error("Unexpected follow check");
    },
  });
  expect(verdict.ruleId).toBe(rule);
});

it("H04 suggests a non-release name for dynamic tag shorthand", () => {
  const { verdict } = evaluateShellCommand('git push --no-follow-tags origin tag "$TAG"', {
    agent: "cc",
    cwd: "/repo",
    repoRoot: "/repo",
    platform: "linux",
  });
  expect(verdict.reason).toContain("Specify a non-release tag explicitly");
});
