import { describe, expect, it } from "vitest";
import {
  ALL_AGENTS,
  evaluateShellCommand,
  type AgentKind,
  type PreToolDecision,
} from "../../src/hook/index.ts";
import { ALLOW_ALL, ASK_NOTICE, DENY_ALL } from "./rules-matrix-edits.ts";

const MERGE = { ...ASK_NOTICE, agy: "deny" } as const;

function expectPolicy(
  command: string,
  expected: Readonly<Record<AgentKind, PreToolDecision>>,
  rule?: string,
) {
  for (const agent of ALL_AGENTS) {
    const { verdict } = evaluateShellCommand(command, {
      agent,
      cwd: "/repo",
      repoRoot: "/repo",
      platform: "linux",
    });
    expect(verdict.decision, agent).toBe(expected[agent]);
    if (rule) expect(verdict.ruleId, agent).toBe(rule);
  }
}

describe("gh option values", () => {
  it.each([
    'repos/o/r/git/refs/heads/main --method="$METHOD"',
    'repos/o/r/git/refs/heads/main --method "$METHOD"',
    '"--method=$METHOD" repos/o/r/git/refs',
    '-X"$METHOD" repos/o/r/git/refs',
    '-X "$METHOD" repos/o/r/git/refs',
    '--header="Accept: $TYPE" repos/o/r/git/refs -XDELETE',
    'repos/o/r/git/refs --field="sha=$SHA"',
    'repos/o/r/git/refs --field "sha=$SHA"',
    '--raw-field="sha=$SHA" repos/o/r/git/refs',
    '-F"sha=$SHA" repos/o/r/git/refs',
    '-f"sha=$SHA" repos/o/r/git/refs',
    '--input="$FILE" repos/o/r/git/refs',
  ])("denies sensitive writes with %s", (args) => {
    expectPolicy(`gh api ${args}`, DENY_ALL, "gh-api-sensitive");
  });

  it.each([
    'gh pr merge 1 --admin="$BOOL"',
    'gh pr --repo="$REPO" merge 1 --admin',
    'gh pr merge 1 --bypass-rules="$BOOL"',
    'gh api repos/o/r/issues -f"bypass=$BOOL"',
  ])("denies %s", (command) => expectPolicy(command, DENY_ALL, "gh-bypass-rules"));

  it.each(['gh release create --title="$TITLE" v1', 'gh release -R"$REPO" create v1'])(
    "keeps the protected tag visible in %s",
    (command) => expectPolicy(command, DENY_ALL, "publish-or-tag"),
  );

  it.each(['--approve="$BOOL"', '-a="$BOOL"'])("gates review with %s", (flag) => {
    expectPolicy(`gh pr review 1 ${flag}`, MERGE, "gh-pr-merge");
  });

  it.each(["false", "False", "FALSE", "f", "F", "0"])(
    "keeps --admin=%s on the ordinary merge policy",
    (value) => {
      expectPolicy(`gh pr merge 1 --admin=${value}`, MERGE, "gh-pr-merge");
    },
  );

  it.each([
    'gh api repos/o/r/issues --field="title=$TITLE"',
    'gh api graphql --input="$FILE"',
    'gh api graphql -f"query=$QUERY"',
    'gh api graphql --raw-field="query=$QUERY"',
  ])("gates ordinary writes and unreadable queries with %s", (command) =>
    expectPolicy(command, ASK_NOTICE, "gh-api-write"),
  );

  it.each([
    'gh api --method=GET repos/o/r/git/refs --field="sha=$SHA"',
    'gh api -X=GET repos/o/r/git/refs --field="sha=$SHA"',
    'gh api -XGET -F"sha=$SHA" repos/o/r/git/refs',
    'gh api --header="$HEADER" repos/o/r/git/refs',
    'gh api graphql -f query="query { viewer { login } }" -F"id=$ID"',
  ])("allows reads with %s", (command) => expectPolicy(command, ALLOW_ALL));
});

describe("GraphQL comments", () => {
  const merge = 'mergePullRequest(input:{pullRequestId:"p"}){clientMutationId}';
  it.each([
    '"#x"',
    String.raw`"quote \" #x"`,
    '"""text " #x\nmore"""',
    String.raw`"""escaped \""" #x"""`,
  ])("keeps a sensitive mutation after %s", (body) => {
    const query = `mutation {first: addComment(input:{subjectId:"a",body:${body}}){clientMutationId} ${merge}}`;
    expectPolicy(`gh api graphql -f 'query=${query}'`, DENY_ALL, "gh-api-sensitive");
  });

  it.each(["\n", "\r\n", "\r"])("ends comments at %j", (newline) => {
    expectPolicy(
      `gh api graphql --field='query=# "ignored" ${newline}mutation { ${merge} }'`,
      DENY_ALL,
      "gh-api-sensitive",
    );
  });

  it("ignores sensitive names in actual comments", () => {
    expectPolicy(
      `gh api graphql -f'query=query { viewer { login } } # mutation { ${merge} }'`,
      ALLOW_ALL,
    );
  });
});
