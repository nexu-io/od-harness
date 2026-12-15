# od-harness size

File size budget: a file should be small enough for a person or an agent to read in one go.

| Files                                                                 | Budget      |
| --------------------------------------------------------------------- | ----------- |
| Source (`.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.mts`, `.cts`) | 800 lines   |
| Tests (`*.test.*`, `*.spec.*`, `__tests__/`) and stylesheets (`.css`) | 1,500 lines |

Files are those git tracks plus untracked files that are not ignored. Only regular files count: symbolic links (to a file or a directory) and submodules are skipped. Lines are counted like `wc -l` (a last line without a newline counts too).

- **Which files count as tests**: only the name decides. A file matching `*.test.*` or `*.spec.*`, or inside a `__tests__/` directory, gets 1,500 lines. Helpers in `test/` or `tests/` directories (`test/helpers.ts`, `tests/setup.ts`) are not test files by this rule and get 800 lines like other source.
- **Which files are not counted**: every other extension. Stylesheets other than `.css` (`.scss`, `.less`), single-file components (`.vue`, `.svelte`), and `.json`, `.md`, `.html` and similar files have no budget. Generated or vendored sources with a counted extension can be excluded (see below).

## Comparison commit

```sh
od-harness size                         # local branch point
od-harness size --merge-base origin/main
od-harness size --base "$HARNESS_BASE_REF"  # integration ref in CI
```

A new or previously in-budget file must fit its ordinary budget. A file already over budget may stay the same size or shrink. For example, if the base has a 910-line source file, 910 passes and 911 fails. Once the branch incorporates a reduction to 850 from the target, the ceiling is 850. Move code into smaller modules to fix a failure.

Size compares from the merge base of `HEAD` and `--base` or the workflow’s `HARNESS_BASE_REF`. It reports the comparison SHA as `base` in JSON. [Choosing a base in CI](verify.md#choosing-a-base-in-ci) Otherwise a local run uses the merge base with `OD_HARNESS_BASE`, `verify.base` in `.harness/config.json`, or `origin/main`, in that order. An explicit flag takes precedence. CI needs a comparison commit. A missing ref, insufficient shared history, or the workflow's literal `HEAD` placeholder for a missing event base exits 2. Fetch the integration branch and enough history (in Actions use `fetch-depth: 0`). For a manual or first-push run, select and fetch the intended comparison commit and pass its SHA.

## Moves and splits

Stage both paths with `git mv` or `git add -A -- <old> <new>`. Size follows the one-to-one rename that `git diff -M30% -l0 <base>` reports within the working directory when the old path is gone. The old file must itself have exceeded the budget for its original path. A 900-line test renamed to ordinary source must therefore fit 800 lines. A 900-line source renamed into a test keeps its 900-line ceiling for that move. Copies, untracked destinations and other pieces of a split get their ordinary budgets. If a heavily edited move misses the threshold, split it to budget or land the recognizable rename in a separate change first.

## Upgrading from the JSON baseline

The base commit supplies every allowance, including on first adoption. The CLI ignores `.harness/size-baseline.json`. The deprecated `--init` and `--update` flags run the same read-only check and report their deprecation. Remove them from scripts. Keep the legacy file while older pins need it and let its owner decide when to delete it. `baseline move` and `ratchet` manage lint suppressions. [Decision and migration](decisions/0006-base-derived-size.md)

## Exclusions

Generated or vendored sources can be excluded in `.harness/config.json` (owner review):

```json
{ "size": { "ignore": ["studio/src/generated/**"] } }
```

Patterns are repo-relative: `dir/` matches a directory, globs support `**`, `*` and `?`. A file that is not valid JSON fails with exit code 2 and the parse error.

Exit codes are 0 for a pass, 1 for size violations and 2 for usage or environment errors, including an unreadable base or malformed configuration.
