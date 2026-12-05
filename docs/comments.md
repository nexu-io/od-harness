# Comment budget

Run the standalone check from the repository root.

```sh
od-harness comments --base origin/main
od-harness comments --base origin/main --format json
od-harness comments --base origin/main --format github
```

The check compares the working tree with the base commit, including committed, staged, unstaged
and untracked changes. It counts added or edited lines in `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`,
`.cjs` and `.css` files. Renames retain their original lines, and deleted lines are ignored.

An added line counts as a comment when it contains only comment text. A line with code and a
trailing comment counts as code. Blank lines, JSDoc, tool markers, license blocks and
`// fail-open:` comments do not count toward the budget. Test and spec files and common test and
fixture directories are skipped. `comments.ignore` in `.harness/config.json` can exclude more
paths using the same Git glob syntax as `clones.ignore`. When `comments.ignore` is omitted,
the check uses `clones.ignore`.

The command emits one notice when the change adds more than 20 counted comment lines and their
number exceeds 5% of the added code lines. A diff with zero added code lines has no ratio and
emits no notice. A completed check exits 0 regardless of the result. Usage and environment
errors exit 2.

The command uses the [shared diagnostic formats](diagnostics.md). Text is the default. The
GitHub format emits a `::notice` workflow command on stderr when the threshold is exceeded.
JSON returns a `DiagnosticReport` with `addedCodeLines`, `addedCommentLines` and the
`commentLines` list of repository-relative paths and 1-based line numbers. The budget diagnostic
has `kind: "comment-budget"` and `severity: "notice"`. A completed check reports `ok: true`,
including when it emits a notice. Use the listed locations to remove comments that repeat the code,
narrate steps, label sections or describe the change. Keep one-line explanations of why.
