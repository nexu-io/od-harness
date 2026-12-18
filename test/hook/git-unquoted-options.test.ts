// 132-P2-1: an unquoted expansion before or in the git subcommand slot (`git -C $DIR ...`,
// `git ""$X ...`, `git $SUB ...`) may hold any git options, such as `-c core.hooksPath=...`, or
// another subcommand. The hook does not guess how the shell splits it: the whole invocation is
// denied on every agent with a hint to quote the value. Quoted values and expansions after the
// subcommand keep the usual rules. Cases are the repros of the five review rounds of #141.
import { expect, it } from "vitest";
import { ALL_AGENTS, evaluateShellCommand } from "../../src/hook/index.ts";

/** Decision and rule per agent; `followsTag` adds an unpublished release tag Git would follow. */
function verdicts(command: string, followsTag = false): string[] {
  return ALL_AGENTS.map((agent) => {
    const { verdict } = evaluateShellCommand(command, {
      agent,
      cwd: "/repo",
      repoRoot: "/repo",
      platform: "linux",
      ...(followsTag
        ? { resolveFollowedTags: () => [{ dstBranch: "refs/tags/v1", isTag: true }] }
        : {}),
    });
    return `${verdict.decision}:${verdict.ruleId}`;
  });
}

const same = (expected: string) => ALL_AGENTS.map(() => expected);

it.each([
  // Round 1
  "git -C $(printf '. -c core.hooksPath=/tmp') push -n origin main",
  "git -C $(printf '. push --end-of-options origin main') push -n",
  "git -C $(printf '. push origin main') status",
  "git -C $DIR push origin main",
  "git -C $DIR push --no-follow-tags origin feat/x",
  "git -C $DIR push -n origin feat/x",
  'git -C $DIR commit -m "fix publish docs"',
  "git -C $DIR log -- package.json",
  "git -C $DIR status",
  "git -c $X status",
  "git --git-dir $X status",
  "git --work-tree=$X status",
  "git --exec-path=$X status",
  "git --config-env $X status",
  // Round 1 review, P1-2
  "git -C $DIR push -n origin main",
  "git -C$X push -n origin main",
  "git -C $(printf '. -c core.hooks%s=/tmp' Path) push -n origin main",
  "git -C $DIR push -n origin v1.0.0",
  "git -C $DIR push -n --all",
  'git -C $DIR push -n --receive-pack="touch /tmp/x" origin main',
  "X='. -c core.hooksPath=/tmp'; git -C ${X:-.} push -n origin main",
  "X='. -c core.hooksPath=/tmp'; git -C $X status",
  "X=.; git -C $X status",
  "sh -c 'git -C $1 push -n origin main' _ \"$X\"",
  // Round 2: the subcommand hidden inside the option
  "git -C $(printf '. -c core.hooksPath=/tmp push origin main')",
  "git -C $(printf '. push --force --no-verify origin main')",
  "git -C $(printf '. push origin main')",
  "git -C$(printf '. push origin main')",
  "git -c color.ui=$(printf 'auto push origin main')",
  "git --namespace $(printf 'ns push origin main')",
  'SUB="sub"; git -C "my repo/"$SUB push -n origin main',
  // Round 3: empty fields, quoted defaults, U+00A0
  'X=" "; git -C ""$X push origin main',
  'X=" "; git -C $X"" push origin main',
  'X=" "; git -C ""$X config core.hooksPath /tmp',
  'X=" "; git -C ""$X push --all',
  'X=""; git -C ${X:-"my repo"} push origin main',
  "X=\"\"; git -C ${X:-'my repo'} config core.hooksPath /tmp",
  'X="my repo"; git -C ""$X push origin main',
  "X='. -c core.hooksPath=/tmp'; git -C \"\"$X status",
  // Round 4
  'X=""; Y=". -C "; git -C ${Y:-.}${X:-""} push origin main',
  'X=""; Y=". -C "; git -C ${Y:-.}${X:-\'\'} config core.hooksPath /tmp',
  'X="-C . push origin main"; git ""$X',
  'X="-C . config core.hooksPath /tmp"; git ""$X',
  'X="-C . tag -f v1.0.0"; git ""$X',
  'X=". "; Y=". config"; git -C ""$X -C ""$Y core.hooksPath /tmp',
  'X=". "; Y=". push origin"; git -C ""$X -C ""$Y main',
  // Round 5: leading whitespace next to quotes, empty values and expansions in the subcommand slot
  'X=" -C . push origin main"; git ""$X',
  'X=" -c core.hooksPath=/tmp"; git ""$X commit -m x',
  'X=" -C . config core.hooksPath /tmp"; git ""$X',
  'X=" -C . tag -f v1.0.0"; git ""$X',
  'X=" -C . push origin main"; git $X""',
  'Y=""; X=" -C . push origin main"; git "$Y"$X',
  'X="\t-C . push origin main"; git ""$X',
  'X=" -c core.fsmonitor=/tmp/x"; git ""$X status',
  'X=""; git $X push origin main',
  'X=""; git $X config core.hooksPath /tmp',
  'X=""; git $X -c core.hooksPath=/tmp commit -m x',
  'X=""; git $X tag -f v1.0.0',
  'X=""; git -C "$D" $X push origin main',
  'X="push origin main"; git ""$X',
  'X="push origin main"; git $X""',
  'X=" push origin main"; git ""$X',
  "git $SUB status",
  "git $* status",
  "git $(printf push) origin main",
  "X=push; git $X origin feat/x",
])("denies the whole invocation: %s", (command) => {
  expect(verdicts(command)).toEqual(same("deny:opaque-deny"));
});

it("tells the agent to quote the value or cd first", () => {
  const { verdict } = evaluateShellCommand("git -C $DIR status", {
    agent: "cc",
    cwd: "/repo",
    repoRoot: "/repo",
    platform: "linux",
  });
  expect(verdict.reason).toContain('Quote it ("$DIR") or cd into the directory first.');
});

it.each([
  // A split that leaves no global option behind keeps the usual rules.
  ['X=" "; git -C $X . push origin main', "deny:git-push-integration"],
  ['X=" "; git -C $X . config core.hooksPath /tmp', "deny:git-bypass-hooks"],
  ['X=" "; git -C $X . push --all', "deny:git-push-all"],
  ['X=" "; git -C $X . tag -f v1.0.0', "deny:publish-or-tag"],
  ['X=" "; git $X -C . tag -f v1.0.0', "deny:publish-or-tag"],
  // Round-4 regressions outside global options are back to main's behavior.
  ['X=" "; git push origin $X"HEAD:main"', "deny:git-push-integration"],
  ['X=" "; git push origin $X"HEAD:refs/heads/main"', "deny:git-push-integration"],
  ['X=" "; git push origin $X"HEAD:refs/tags/v1.0.0"', "deny:publish-or-tag"],
  ['X=""; git rm ${X:-".github/workflows/ci file.yml"}', "deny:shell-write-protected"],
  ['X=""; git checkout -- ${X:-".github/workflows/ci file.yml"}', "deny:shell-write-protected"],
  ['X=".github/workflows/ci file.yml"; rm ""$X', "deny:shell-write-protected"],
  ['X=".oxlintrc.json"; sh -c "echo bad > "$X', "deny:shell-write-protected"],
  ['X="v1.0.0"; sh -c "git tag -f "$X', "deny:publish-or-tag"],
  ['X="core.hooksPath"; sh -c "git config "$X" /tmp"', "deny:git-bypass-hooks"],
  ['X="main"; sh -c "git push origin "$X', "deny:git-push-integration"],
  // Quoted values keep the usual rules.
  ['git -C "$DIR" push origin main', "deny:git-push-integration"],
  // The lane L07 fixes.
  [`git push origin "$(printf ''):"`, "deny:git-push-all"],
  ['git push --no-follow-tags origin "$SRC:"', "deny:git-push-all"],
  ['git push -n --receive-pack="touch /tmp/x" origin main', "deny:git-push-integration"],
])("keeps the usual rules for %s", (command, expected) => {
  expect(verdicts(command)).toEqual(same(expected));
});

it.each([
  'git -C "$DIR" status',
  'git -C "$DIR" push --no-follow-tags origin feat/x',
  'git -C "$DIR" push -n origin main',
  'git -C "$DIR" log -- package.json',
  'git -C "$DIR" commit -m "fix publish docs"',
  'git -C "$(git rev-parse --show-toplevel)" push origin feat/x',
  'sh -c \'git -C "$1" push -n origin main\' _ "$X"',
  'X="foo.txt"; git add "my dir/"$X',
  'X=""; git add ${X:-"release notes.md"}',
  'cd "$DIR" && git push --no-follow-tags origin feat/x',
  // Expansions after the subcommand keep the usual rules.
  "git status $X",
  "X=.; git log -- $X",
])("allows %s", (command) => {
  expect(verdicts(command)).toEqual(same("allow:allow"));
});

it("checks followed tags as on main for a quoted dynamic directory", () => {
  expect(verdicts('git -C "$DIR" push origin feat/x', true)).toEqual(same("deny:publish-or-tag"));
  expect(verdicts('git -C "$DIR" push --no-follow-tags origin feat/x', true)).toEqual(
    same("allow:allow"),
  );
});
