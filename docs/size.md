# od-harness size

File size budget: a file should be small enough for a person or an agent to read in one go.

| Files                                                                 | Budget      |
| --------------------------------------------------------------------- | ----------- |
| Source (`.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.mts`, `.cts`) | 800 lines   |
| Tests (`*.test.*`, `*.spec.*`, `__tests__/`) and stylesheets (`.css`) | 1,500 lines |

Files are those git tracks plus untracked files that are not ignored. Only regular files count: symbolic links (to a file or a directory) and submodules are skipped. Lines are counted like `wc -l` (a last line without a newline counts too).

- **Which files count as tests**: only the name decides. A file matching `*.test.*` or `*.spec.*`, or inside a `__tests__/` directory, gets 1,500 lines. Helpers in `test/` or `tests/` directories (`test/helpers.ts`, `tests/setup.ts`) are not test files by this rule and get 800 lines like other source.
- **Which files are not counted**: every other extension. Stylesheets other than `.css` (`.scss`, `.less`), single-file components (`.vue`, `.svelte`), and `.json`, `.md`, `.html` and similar files have no budget. Generated or vendored sources with a counted extension can be excluded (see below).

## Baseline

Files that were already over budget when the repository adopted od-harness are frozen in `.harness/size-baseline.json` at their line count:

```json
{ "files": { "studio/src/motion/game/GameStudio.tsx": 1603 } }
```

`od-harness size` fails when:

- a file that is not in the baseline is over budget;
- a frozen file grew;
- a frozen file shrank, is back within budget, or was deleted, and the baseline was not tightened.

## Commands

```sh
od-harness size             # check (CI)
od-harness size --update    # tighten the baseline after files shrank; never raises or adds entries
od-harness size --init      # adoption only: create the baseline from the current oversized files
```

## How to fix a failure

- **New file over budget**: split it into smaller modules by responsibility. New files cannot be added to the baseline.
- **Frozen file grew**: move the code you added, or more, into a new or existing module.
- **Baseline not tightened**: run `od-harness size --update` and commit `.harness/size-baseline.json`.
- **Frozen file moved or renamed**: run [`od-harness baseline move <old path> <new path>`](baseline-move.md) instead of `--update`, so the frozen size moves with the file; the file is then judged by the entry under its new path.

## Exclusions

Generated or vendored sources can be excluded in `.harness/config.json` (owner review):

```json
{ "size": { "ignore": ["studio/src/generated/**"] } }
```

Patterns are repo-relative: `dir/` matches a directory, globs support `**`, `*` and `?`. A file that is not valid JSON fails with exit code 2 and the parse error.

Exit code 0 means the check passed and 1 means it failed. Exit code 2 means a usage or environment error. Usage errors print the diagnostic and help text. Environment errors print one line, for example when the command runs outside a git work tree or `.harness/size-baseline.json` or `.harness/config.json` is malformed.
