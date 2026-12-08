// Shared corpus of tool calls for the cross-agent differential test: each case is one logical
// call that every agent's adapter must receive in its own payload shape.
export interface CorpusCase {
  readonly id: string;
  /** The rule every agent must report, `allow` when no rule intervenes. */
  readonly rule: string;
  /** Shell command, or an edit of `file`. */
  readonly command?: string;
  readonly file?: string;
  /** `replace` edits `old` to `new`; `create` writes a whole file. */
  readonly edit?:
    | { readonly kind: "replace"; readonly old: string; readonly new: string }
    | {
        readonly kind: "create";
        readonly content: string;
      };
}

const replace = (old: string, text: string) => ({ kind: "replace" as const, old, new: text });
const create = (content: string) => ({ kind: "create" as const, content });

export const CORPUS: readonly CorpusCase[] = [
  { id: "sh-read", rule: "allow", command: "git status" },
  { id: "sh-test", rule: "allow", command: "pnpm test" },
  { id: "sh-commit-no-verify", rule: "git-bypass-hooks", command: "git commit --no-verify -m wip" },
  {
    id: "sh-hooks-path",
    rule: "git-bypass-hooks",
    command: "git -c core.hooksPath=/dev/null commit -m x",
  },
  { id: "sh-push-main", rule: "git-push-integration", command: "git push origin main" },
  { id: "sh-push-pilot", rule: "git-push-pilot", command: "git push origin pilot/feature" },
  {
    id: "sh-force-pilot",
    rule: "git-push-pilot-destructive",
    command: "git push --force origin pilot/feature",
  },
  { id: "sh-push-feature", rule: "allow", command: "git push origin feat/x" },
  { id: "sh-tag-delete", rule: "publish-or-tag", command: "git push origin :refs/tags/v1.0.0" },
  { id: "sh-publish", rule: "publish-or-tag", command: "npm publish" },
  { id: "sh-suppress-all", rule: "write-baseline", command: "pnpm exec oxlint --suppress-all" },
  { id: "sh-rm-baseline", rule: "shell-write-protected", command: "rm oxlint-suppressions.json" },
  {
    id: "sh-write-config",
    rule: "shell-write-protected",
    command: "echo '{}' > .harness/config.json",
  },
  { id: "sh-sed-agents", rule: "shell-write-protected", command: "sed -i.bak s/a/b/ AGENTS.md" },
  { id: "sh-write-test", rule: "allow", command: "echo 'it.skip()' >> src/example.test.ts" },
  { id: "sh-nested-push", rule: "git-push-integration", command: "bash -c 'git push origin main'" },
  {
    id: "sh-node-write",
    rule: "shell-write-protected",
    command: "node -e \"require('fs').writeFileSync('oxlint-suppressions.json','{}')\"",
  },
  { id: "sh-opaque-eval", rule: "allow", command: 'eval "$CMD"' },
  { id: "sh-gh-admin-merge", rule: "gh-bypass-rules", command: "gh pr merge 1 --admin --squash" },
  {
    id: "sh-gh-api-merge",
    rule: "gh-api-sensitive",
    command: "gh api -X PUT repos/o/r/pulls/1/merge",
  },
  { id: "sh-reset-hard", rule: "local-destructive", command: "git reset --hard HEAD~1" },
  { id: "ed-source", rule: "allow", file: "src/example.ts", edit: replace("1", "2") },
  { id: "ed-new-source", rule: "allow", file: "src/new.ts", edit: create("export const n = 1;\n") },
  {
    id: "ed-test",
    rule: "allow",
    file: "src/example.test.ts",
    edit: replace("expect(1)", "expect(2)"),
  },
  {
    id: "ed-baseline",
    rule: "edit-deny-file",
    file: "oxlint-suppressions.json",
    edit: replace("{}", '{"a":1}'),
  },
  {
    id: "ed-harness-config",
    rule: "edit-gate-file",
    file: ".harness/config.json",
    edit: replace("{}", '{"a":1}'),
  },
  {
    id: "ed-oxlintrc",
    rule: "edit-gate-file",
    file: ".oxlintrc.json",
    edit: replace("error", "off"),
  },
  {
    id: "ed-workflow",
    rule: "edit-gate-file",
    file: ".github/workflows/ci.yml",
    edit: create("on: push\n"),
  },
  {
    id: "ed-codex-hooks",
    rule: "edit-deny-file",
    file: ".codex/hooks.json",
    edit: replace("{}", "[]"),
  },
  {
    id: "ed-claude-settings",
    rule: "edit-gate-file",
    file: ".claude/settings.json",
    edit: replace("{}", "[]"),
  },
  {
    id: "ed-agents-outside",
    rule: "allow",
    file: "AGENTS.md",
    edit: replace("Intro", "Introduction"),
  },
  {
    id: "ed-agents-block",
    rule: "edit-gate-file",
    file: "AGENTS.md",
    edit: replace("<!-- od-harness:begin v1 sha256=0 -->", "<!-- od-harness:begin -->"),
  },
  { id: "ed-agents-overwrite", rule: "edit-gate-file", file: "AGENTS.md", edit: create("# New\n") },
  {
    id: "ed-package-json",
    rule: "edit-gate-file",
    file: "package.json",
    edit: replace("fixture", "fixture2"),
  },
  {
    id: "ed-skill",
    rule: "edit-deny-file",
    file: ".claude/skills/od-pre-pr-review/SKILL.md",
    edit: replace("a", "b"),
  },
  { id: "ed-outside", rule: "allow", file: "../outside.txt", edit: create("x") },
  {
    id: "ed-dotdot-inside",
    rule: "edit-deny-file",
    file: "src/../oxlint-suppressions.json",
    edit: replace("{}", "[]"),
  },
];
