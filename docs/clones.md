# od-harness clones

No new duplicated code. `od-harness clones --base <ref>` runs [jscpd](https://github.com/kucherenko/jscpd) on the working tree and on the base commit and fails when this change adds a clone. Clones the base already has are tolerated; there is no baseline file to maintain.

The reusable workflow passes `HARNESS_BASE_REF` (the event base) to standalone `clones` by default. With [`resolve-comparison-base: true`](verify.md#choosing-a-base-in-ci), it passes `HARNESS_COMPARISON_BASE` instead. Extra commands can read the original event SHA in both `HARNESS_EVENT_BASE_REF` and `HARNESS_BASE_REF`.

Only projects running `clones` need the optional peer `jscpd`. Install exactly 5.4.3 with `pnpm add -D -E jscpd@5.4.3` or `npm install -D -E jscpd@5.4.3` and commit the lockfile. The CLI loads it when this check runs. A missing or incompatible version exits 2, including in `verify`.

```text
od-harness clones --base <ref>
```

Exit codes: 0 no new clone, 1 a new clone (or code hidden from jscpd, below), 2 usage or environment error (an unknown ref, jscpd failed, nothing was scanned).

In CI, a self-reference such as `--base HEAD` exits 2. The standalone command compares the supplied commit directly, even on a branch push. For example, pass `--base origin/main` to check the whole topic branch. Under [verify --ci](verify.md#choosing-a-base-in-ci), a branch push uses the event’s previous tip. Local runs can use `--base HEAD` to check uncommitted edits.

## What counts

jscpd 5.4.3 runs with these settings, the ones of the maintainability report openmotion and opengame ran before:

| Setting | Value                                                                                                           |
| ------- | --------------------------------------------------------------------------------------------------------------- |
| formats | `javascript`, `typescript`, `jsx`, `tsx`                                                                        |
| mode    | `weak` (comments are not compared)                                                                              |
| size    | at least 12 lines and 80 tokens                                                                                 |
| ignored | only the globs in `clones.ignore` of `.harness/config.json`; od-harness ignores no path or file name of its own |
| git     | files that `.gitignore` or an `.ignore` file excludes are not scanned (jscpd reads both), also tracked ones     |

od-harness has no ignore list of its own: without `clones.ignore`, jscpd scans every JavaScript and TypeScript file that git does not ignore, tests, fixtures, generated and vendored code included. A repository lists what the gate does not check in `.harness/config.json`, which the platform owner reviews (CODEOWNERS): a listed path is not checked at all, and the owner decides what is added or removed. Start from the [recommended configuration](adopting.md#3a-configure-the-incremental-checks) (dependencies, built and vendored code, type declarations, minified files, tests, fixtures and mocks, generated code, and the extra globs of the maintainability report's `jscpd.json`).

Globs are relative to the directory od-harness runs in. A `.jscpd.json` in the repository is not read; the settings above and `clones.ignore` are the only configuration. `od-harness unused` does not read `clones.ignore`: what knip leaves out is set in the knip configuration ([unused](unused.md)).

## How "new" is decided

1. jscpd's own comparison (`--baseline-from-ref <base> --fail-on-new-clones 0`): it checks the base commit out in a temporary git worktree, scans it with the same settings and fingerprints every clone by the text of its two fragments. A clone whose fingerprint the base does not have, or has fewer times, is new. Line shifts and renamed files keep a clone's fingerprint.
2. od-harness then keeps only the new clones that touch lines this change adds or edits (from `git diff --text --find-renames <base>` over the files jscpd scans—the extensions below, and files without them whose first line is a shebang that contains `node`—and the files of new clones; untracked files count whole). `--text` reads every such file as text, so a `-diff` or `binary` attribute in `.gitattributes` does not hide its lines. jscpd pairs the copies of a fragment in scan order, so when a file with three or more copies moves, jscpd can pair the copies differently and report an old clone as new. Such re-paired clones in unchanged code are not counted; the summary says how many there were.

Consequences:

- Copying a function into a new or existing file fails.
- Editing code that is already duplicated, even a comment or whitespace inside the copied lines, gives the clone a new fingerprint: it counts as new. Deduplicate it in that change.
- Moving or renaming files does not create clones.

## How to fix a failure

The report names both copies (`src/a.ts:10-30 duplicates src/b.ts:5-25 (21 lines)`).

- **Fix**: extract the shared code into one function or module and call it from both places. Look for an existing implementation first (the capability index of the repository, if it has one).
- **Exemption**: generated or vendored code and fixtures are excluded through `clones.ignore` in `.harness/config.json`, which the platform owner reviews (CODEOWNERS).
- **Not an exemption**: the marker text `jscpd:ignore-start` / `jscpd:ignore-end`. jscpd honours the markers anywhere in a file's text (also in a string or code), so in a file jscpd scans with these formats—one with the extension `.js`, `.jsx`, `.mjs`, `.cjs`, `.es`, `.es6`, `.ts`, `.tsx`, `.mts` or `.cts`, or a file without such an extension whose first line is a shebang that contains `node` (such as `#!/usr/bin/env node`, `#!/usr/bin/node16` or `#!/usr/bin/env nodemon`)—any added or edited line that holds `jscpd:ignore-start` or `jscpd:ignore-end` fails, also a marker moved from elsewhere or an end marker that closes a start the base already has; the report names the files. Markers on lines the change does not touch are left alone.
- **Not an exemption either**: ignore rules. jscpd skips files that `.gitignore` or an `.ignore` file excludes, even tracked ones (`git add -f`). Among the files with those extensions or such a shebang, `od-harness clones` lists the tracked ones such rules exclude (`git ls-files --cached --ignored`, with `--exclude-standard` and with `--exclude-per-directory=.ignore`) and fails when the change adds or edits one of them, or edits a `.gitignore` or `.ignore` file anywhere in the repository (then every listed file counts, so ignoring the existing copy of a new clone fails too). Fix: change the rule so it no longer matches the file, or add a `!path` exception after it. A rule that excludes a parent directory (`dir/`) cannot be undone with `!path`, because git does not look inside an excluded directory: exclude its contents instead (`dir/*`), then add `!dir/file`. Generated or vendored code goes into `clones.ignore`, and a file listed there is not reported.

## Requirements

- The base commit must be in the clone: `gates.yml` checks out with `fetch-depth: 0`. A missing base is a usage error (exit 2), never a pass.
- jscpd adds a temporary git worktree to the repository during the run and removes it afterwards.
- jscpd ships prebuilt binaries for Linux, macOS and Windows (x64, arm64) as optional dependencies; npm and pnpm install the one for the platform.
