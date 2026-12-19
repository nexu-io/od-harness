# Verify a change

Run `od-harness verify` from the repository root before sharing a change. Install the repository dependencies first.

```sh
od-harness verify --quick
od-harness verify
od-harness verify --format json
od-harness verify --ci --base "$HARNESS_BASE_REF"
```

| Check               | Quick                                                                      | Default                                                | CI                                       |
| ------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------ | ---------------------------------------- |
| Oxlint              | Changed JavaScript and TypeScript files                                    | Changed JavaScript and TypeScript files                | Entire repository                        |
| Lint scope          | Entire repository                                                          | Entire repository                                      | Entire repository                        |
| Size and ratchet    | Entire repository                                                          | Entire repository                                      | Entire repository                        |
| Typecheck           | Affected configured projects                                               | Affected configured projects                           | All configured projects                  |
| Agent instructions  | If instructions, manifests, ignore rules, config or reference paths change | Same as quick                                          | Every run                                |
| Repository commands | Entries marked `quick: true` whose `when` matches                          | According to `when`                                    | All entries                              |
| Runtime evidence    | Validate matching receipts, capture with `--evidence`                      | Same as quick                                          | Capture matching entries with `ci: true` |
| Clones and unused   | Skipped                                                                    | When enabled                                           | When enabled                             |
| OpenAPI compat      | When enabled                                                               | When enabled                                           | When enabled                             |
| Tests               | Skipped                                                                    | Matching tests and changed tests for affected projects | All configured test projects             |

Local checks and CI pull requests compare the working tree with the merge base of `HEAD` and the selected ref. GitHub Actions branch pushes compare with the previous tip. This includes committed, staged, unstaged and unignored untracked changes. Local lint runs on files that still exist. A deleted source file can trigger typecheck, surviving related tests and extras for its path. Verify skips a local test project if its only candidates are deleted and no matching tests survive. Deletions still participate in the ratchet and can trigger a check for broken instruction references. Git compares changed lines as text, including files marked `binary` or `-diff`. When Oxlint reports a rule above its frozen count, verify identifies diagnostics on changed lines and groups the other occurrences.

In every mode verify passes the resolved comparison commit to size. Growth in a previously oversized file fails even if its legacy JSON entry was raised. A reduction passes immediately. Merge-base comparisons require shared history with the supplied base. [Size budgets](size.md)

When Oxlint reports unused suppressions, verify warns in `checks[].notes` and GitHub annotations by default. With only unused suppressions in CI, verify prunes a temporary copy to count them. If counting fails the warning still appears with “Count unavailable”. Local runs and reports mixed with real findings flag the slack without a count. New violations, warnings and unused disable directives still fail lint.

To close the window for reusing a fixed violation, run `od-harness verify --ci --base "$HARNESS_BASE_REF" --baseline-slack error`. This fails lint with a `baseline-slack` diagnostic (exit 1) when Oxlint reports unused suppressions. Explicit `warn` and `error` require CI mode with lint enabled. Start with `warn`, then run [`od-harness baseline refresh`](ratchet.md#refresh-the-lint-baseline) from a clean worktree and commit the smaller baseline with the fix. Use `baseline refresh --check` for a read-only check. Ratchet still checks growth and missing files.

For example, fixing one of two frozen findings leaves room for another finding under the same file and rule. Enforce pruning on the fixing PR. Once that room is filled, a count comparison cannot identify the replacement, including a replacement in the same PR.

The `lint-scope` check guards alternate lint configs and ignored tracked files in every mode. To omit it for a run, pass `--skip lint-scope`.

The local base ref comes from `--base <ref>`, then a nonblank `OD_HARNESS_BASE`, then `verify.base`, then `origin/main`. For example, the pilot branch can commit `"verify": {"base": "origin/pilot/mfe"}` in `.harness/config.json`. Verify resolves this base before running any checks, including ratchet. An unavailable ref or history without a merge base exits 2 with a fetch hint. For a remote-free task sandbox, set `OD_HARNESS_BASE` to the initial snapshot SHA before starting the agent. The fixed SHA also covers changes the agent later commits. CI requires `--base <ref>` or `--base-sha <sha>`.

## Choosing a base in CI

Fetch full history with `fetch-depth: 0`. Verify, size and ratchet report the actual comparison SHA in text and in the JSON field `base`. Verify passes this SHA to its checks and exports it as `HARNESS_BASE_REF` for project commands. Lint scope always inspects the whole checkout.

For a GitHub Actions **branch push**, pass the event’s `before` SHA as `--base`. The CLI verifies the event ref, the checked-out `HEAD` against `after` and `GITHUB_SHA`, and the supplied commit against `before`. A force push can undo a reduction or remove an API, so all verify checks use that exact previous tip even when the histories diverge. A missing or unverifiable event base exits 2. Fetch the previous commit explicitly if a force push left it outside the fetched history.

The reusable workflow can resolve the comparison for standalone `clones`, `unused` and `openapi-compat` before any gate runs. In a workflow with multiple triggers, restrict this option to events that supply a base. This example enables it for pull requests and merge queues in the calling job’s `with` block.

```yaml
resolve-comparison-base: ${{ github.event_name == 'pull_request' || github.event_name == 'merge_group' }}
```

With this option enabled, the workflow exits 2 if the event has no base (a first push or manual dispatch) or if the resolved comparison equals `HEAD` (for example, an empty PR at the target tip). Even a force-push rollback requires a distinct comparison. A verified branch push uses the previous tip directly, so a rollback can satisfy this requirement even when the merge base is `HEAD`. Outside a branch push, `verify --ci --base <ref>` allows an explicit integration ref whose merge base is `HEAD`.

For a **release tag** or a manual check on main, `od-harness verify --ci --base origin/main` uses the merge base. A branch, tag or commit SHA can also serve as the integration ref. When the checkout is at the tip of main or already in its history, that commit is `HEAD`. A clean checkout has no changes to report. Verify still runs the configured CI checks, including full lint and project commands. To check what the release commit introduced, use `--base HEAD^`.

For a **manual run** with an exact base, fetch a distinct commit and pass its full SHA to compare directly, including across separate histories.

```sh
od-harness size --base-sha "$sha"
od-harness ratchet --base-sha "$sha"
od-harness verify --ci --base-sha "$sha"
```

These options are alternatives to `--base`. A branch push still requires the event’s previous tip. For a first push with no previous tip, start a manual run with a chosen commit.

CI rejects a missing or empty base and expressions that point back to the checkout, including `HEAD` (regardless of case), `@`, `HEAD~0`, `HEAD^0` and reflog expressions such as `HEAD@{0 seconds ago}`. These exit 2 even when `HARNESS_BASE_REF` is unset or size is disabled. This also applies to `verify --ci` run locally. Git also accepts `@@{0 seconds ago}` as a spelling of `HEAD@{0 seconds ago}`. A reflog entry that resolves to a different commit remains valid even when its merge base is the checked-out release. Without `--ci`, local checks can still compare uncommitted edits with `HEAD`.

For a custom `pull_request` job using the default Actions checkout, compare the synthetic merge with its first parent, the target actually used for that merge. After installing dependencies, run the verification step shown here.

```yaml
- uses: actions/checkout@v7
  with:
    fetch-depth: 0
    persist-credentials: false
# Install locked dependencies here.
- name: Verify the PR merge
  run: |
    test "$(git rev-parse HEAD^2)" = "${{ github.event.pull_request.head.sha }}"
    base=$(git merge-base HEAD HEAD^1)
    pnpm exec od-harness verify --ci --base "$base"
```

GitHub can rebuild the merge on a newer target than `github.event.pull_request.base.sha`. When given that event SHA, the CLI uses the newer first parent only on a matching Actions PR merge ref, with `HEAD` equal to `GITHUB_SHA`, the PR head as second parent and the event base an ancestor of the first parent.

For a job checking out the **topic branch itself**, fetch the current target and set `base=$(git merge-base HEAD "refs/remotes/origin/$GITHUB_BASE_REF")`. This also works after the topic merges the target. The first parent of a topic merge belongs to the topic and can hide committed changes if used as the base. An old SHA already in the topic’s history is its own merge base. Without matching event metadata the CLI keeps that SHA, so refresh the target ref before computing the base.

Verify includes working-tree differences. If an unexpected path remains, compare `git diff --name-only "$base" HEAD` with `git status --short`. Checkout filters such as Git LFS can leave files modified before the job runs.

## Local verification receipts

Quick and default runs from the worktree root save a receipt in the private [hook state directory](hooks.md#runtime-and-configuration) when the before and after change fingerprints agree. The receipt records the resolved base SHA, fingerprint, harness version, mode, skipped checks, exit code and completion time. A successful receipt can save a matching [Stop check](hooks.md#reusing-a-local-verification) for the same worktree. `verify` always runs its selected checks, and `verify --ci` neither reads nor writes receipts.

## Runtime evidence

Use `verify.evidence` in `.harness/config.json` to request one file per matching rule. For example, a shell screenshot and a sanitized HTTP response can use separate producers.

```json
{
  "verify": {
    "evidence": [
      {
        "id": "shell.png",
        "kind": "screenshot",
        "paths": ["apps/shell/src/**", "apps/shell/index.html"],
        "run": "node scripts/capture-shell.mjs"
      },
      {
        "id": "route.json",
        "kind": "http",
        "paths": ["apps/gateway/**"],
        "run": "node scripts/check-route.mjs",
        "ci": true
      }
    ]
  }
}
```

- Choose a unique `id` of up to 80 letters, digits, underscores, hyphens and dots, starting with a character other than a dot. Include a file extension if the producer needs one. The `kind` label accepts up to 64 letters, digits, underscores and hyphens.
- List one or more repository-relative `paths` using `*`, `**` and `?`. Selection includes committed changes, staged paths, unstaged changes, deletions, both sides of renames and unignored untracked files. A rule runs once even if several paths match.
- Supply a trusted Bash `run` command. It receives the resolved `HARNESS_BASE_REF`, local package binaries on `PATH` and a fresh absolute path in `OD_HARNESS_EVIDENCE_FILE`. Write one nonempty regular file there, for example with `await page.screenshot({ path: process.env.OD_HARNESS_EVIDENCE_FILE })`. Validate the expected page or response before exiting zero. Avoid changing the checkout. Exclude credentials and private data. Put safe diagnostics on stderr. On failure the CLI shows its last 2,000 characters. Receipts omit command output.
- Exit 1 for a failed assertion and 69 for missing prerequisites such as an unavailable browser. Launch errors, a 120-second timeout and exits 126 or 127 also indicate unavailable tooling. Verify reports setup errors with exit 2. [Stop](hooks.md#runtime-evidence) warns for five minutes after an unavailable result for that change.
- `ci` defaults to false. When enabled, `verify --ci --base <ref>` runs the producer for matching changes and checks fresh output. Ensure the runner has the required services and dependencies. CI ignores local receipts.

Run `od-harness verify --quick --evidence` or `od-harness verify --evidence` from the root to collect files. Producers run in order after the other checks. Inspect and attach the listed files to your report. A normal quick or default verify checks the receipts and reports failures as `evidence/<id>`. Recollect after any edit, after staging, after a base or producer change, or after one hour. Evidence lives in the private temporary hook directory and may disappear during cleanup. [Receipt format and trust boundary](decisions/0009-runtime-evidence.md)

## Local concurrency

Default and `--ci` runs on a developer machine share host-level slots across repositories and worktrees. The slot count defaults to the number of available logical CPUs divided by four, rounded down with a minimum of two. Set `OD_HARNESS_VERIFY_SLOTS` to a positive integer to override it. Runs wait for a slot when all slots are occupied. The default slot directory in the OS temporary directory is `od-harness-verify-slots-<uid>` on POSIX and `od-harness-verify-slots` elsewhere. Set `OD_HARNESS_SLOT_DIR` to a nonblank path to override it.

When multiple slots are occupied, verify sets thread and worker defaults for new subprocesses using the available CPU count and current slot occupancy. Explicit environment settings take precedence. When only one slot is occupied, verify leaves the tool defaults in effect. `--quick`, `--no-slot`, `OD_HARNESS_NO_SLOT=1`, and a truthy `CI` or `GITHUB_ACTIONS` environment variable bypass slots and their thread defaults.

On macOS, `od-harness doctor` suggests a `.metadata_never_index` marker in the parent directory when neither a linked worktree nor its parent has the marker. This advisory helps reduce Spotlight indexing during parallel runs.

## Repository configuration

Set repository-specific checks in the owner-reviewed `.harness/config.json`. A repository that only needs the built-in gates can omit `verify`.

```json
{
  "verify": {
    "base": "origin/main",
    "clones": false,
    "unused": false,
    "prepare": [{ "run": "pnpm build", "when": "typecheck|tests" }],
    "typecheck": [
      { "id": "web", "run": "pnpm typecheck", "paths": ["apps/web/**", "packages/**"] }
    ],
    "tests": [
      {
        "id": "web",
        "runner": "vitest",
        "config": "apps/web/vitest.config.ts",
        "paths": ["apps/web/**", "packages/**"],
        "roots": ["apps/web/tests"]
      },
      {
        "id": "backend",
        "runner": "node-test",
        "glob": "tests/backend/*.test.ts",
        "paths": ["apps/backend/**", "tests/backend/**"],
        "roots": ["tests/backend"]
      }
    ],
    "agentsDocs": { "paths": ["docs/contributing/**"] },
    "extra": [{ "id": "format", "run": "pnpm format:check", "when": ["docs/**", "src/**"] }]
  }
}
```

- `lint`, `size` and `ratchet` default to true. `clones`, `unused` and `openapiCompat` default to false, matching the default workflow inputs. Set the booleans to match the gates enabled in CI. Install the [optional gate tools](adopting.md#3a-configure-the-incremental-checks) before enabling `clones` or `unused`. [OpenAPI compatibility gate](openapi-compat.md)
- `prepare` commands run in order before selected typechecks and tests. `when` accepts `typecheck`, `tests` and `typecheck|tests` (the default). CI runs all preparation commands.
- `typecheck[].paths` and `tests[].paths` select affected projects locally and default to all paths. Patterns are repository-relative and accept `*`, `**` and `?`. CI selects all projects.
- `tests[].roots` adds directories, searched recursively, to the source file's own directory. For each changed JavaScript or TypeScript source, verify takes the basename before the first dot and looks for `<stem>*.test.*`. For example `Dock.view.tsx` matches `DockTabs.test.tsx`. Changed tests must be in project paths or roots and match the glob when one is configured. Verify passes absolute paths to the runner so it can select files below a custom Vitest root. A project with a current test candidate and zero matched files fails, as does a runner that reports zero tests or files.
- `tests[].config` selects a Vitest configuration. Verify looks for Vitest from the config directory, then from the repository root, then on `PATH`. Vitest evaluates its own include patterns relative to its configured root, which defaults to the repository root. `tests[].glob` filters both changed and discovered test files locally and supplies the CI file selection for the Node runner. Set `tests[].run` to use a specific repository command in CI. Otherwise verify runs the configured runner without the local changed-file selection.
- Set `verify.agentsDocs` to `{}` to enable the same reference check as [`od-harness agents docs`](agents.md). Changes to instruction files, package manifests, root or nested `.gitignore` files, `.harness/config.json` or referenced paths trigger it locally. `verify.agentsDocs.paths` adds watched paths. Use `verify.extra` for custom repository documentation commands.
- `extra[].when` is `"always"` by default. It also accepts a path pattern or array of patterns, matched against changed paths including deletions. Quick mode requires both a matching `when` and `quick: true`. CI runs all extras in their listed order.
- Shell commands run from the repository root with Bash, local package binaries on `PATH`, and the resolved commit in `HARNESS_BASE_REF`. Verify runs at most three checks at a time.

## Strict CI checks

Use `od-harness verify --ci --base "$base" --strict-checks --require-checks lint-scope,lint,size,ratchet` to distinguish findings from incomplete verification. Both flags are optional. Existing configurations keep their behavior without strict checks.

- Strict mode rejects unknown top-level keys in `.harness/config.json` (such as `verfy` for `verify`), unknown keys under `verify`, duplicate check IDs and an empty check list. Repeat `--require-checks` or separate IDs with commas to require a minimum set before execution. Use exact report IDs such as `openapi-compat`, `tests/app` or `extra/docs`. Include this list in trusted CI configuration to catch a missing gate even if `lint-scope` still runs.
- Exit 2 takes priority over findings. It covers failed preparation, zero tests reported by a runner, missing or inconsistent Vitest results and invalid Oxlint reports. Oxlint must return 0 with empty diagnostics or 1 with diagnostics. Annotations come from that same JSON scan. Unused suppressions warn by default. With `--baseline-slack error`, they produce findings (raw exit 1, process exit 0 in advisory mode).
- For `typecheck`, `extra` and custom `tests` commands, every nonzero exit means unverified unless the command declares its finding codes. For example, `{"id":"docs","run":"node check-docs.mjs","findingExitCodes":[1]}` treats 1 as a finding and 2 as an execution failure. Use integers from 1 through 125. Strict command results include `rawExit` when classified by exit code. Only declare codes the command reserves for findings. Wrap tools that reuse a code for startup errors and violations to check their output first.

## Output

Verify uses the [shared CLI diagnostic formats](diagnostics.md). Text is the default and shows up to 20 diagnostic entries per check. Verify groups lint diagnostics that share a rule and identical diagnostic text, including the fix and exemption. A group shows the first location with the full diagnostic, up to nine additional locations, and a count of any further locations. Use `--format json` to see every diagnostic. `--format github` prints an annotation for each diagnostic and the check status. Text also emits complete annotations when `GITHUB_ACTIONS=true`. In default CI mode, Oxlint annotations use Oxlint's GitHub formatter, matching the workflow.

`--format json` writes one `VerifyReport` on stdout. `--json` is an alias and can be used with `--format json`. The report has the shared `ok`, `diagnostics` and `summary` fields, plus `mode`, `base` (commit SHA), `changedFiles`, `checks`, `exitCode` and `durationMs`. `changedFiles` lists changed files still present on disk. Each check includes the shared diagnostic fields plus `id`, `status` and `durationMs`. The top-level `diagnostics` includes every check's diagnostics in check order. The lint check can include `column` and `isNew` for a known source location and changed-line status. Diagnostics without a file use an empty `file` and line 1.

Exit codes are 0 if all selected checks pass or skip, 1 if a check finds a violation and 2 for invalid usage or a check that cannot run. Exit code 2 writes errors to stderr, including when JSON was requested.

## CI verdicts and advisory mode

Use `--advisory` or `--result-file <path>` with `verify --ci` to opt into strict checks and a versioned result. Either option selects one JSON object on stdout, including on exit 2 and on argument, checkout, configuration or base errors. Plain `--json` keeps the existing output described above.

```sh
od-harness verify --ci --base "$base" --advisory \
  --require-checks lint-scope,lint,size,ratchet \
  --result-file "$RUNNER_TEMP/verify-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT.json"
```

| verdict    | ok    | rawExit / exitCode | processExit with --advisory |
| ---------- | ----- | ------------------ | --------------------------- |
| clean      | true  | 0                  | 0                           |
| findings   | false | 1                  | 0                           |
| unverified | false | 2                  | 2                           |

Without `--advisory`, the process returns the raw exit. The version 1 result includes `verdict`, `rawExit`, `processExit`, `phase`, `notes` and the verification fields above. Early failures have empty checks and a null base until resolved. Both options emit annotations and a verdict on stderr. Advisory mode issues warnings for confirmed findings, keeps errors for execution failures and appends a bounded check summary to `GITHUB_STEP_SUMMARY` when set.

Choose a fresh path in an existing, trusted directory outside the checkout. Existing files and write failures cause exit 2. Treat a missing, stale, unreadable or inconsistent result as unverified, including when the CLI never starts or is killed. Keep results private because diagnostics can contain command output. In Actions, a step with `continue-on-error` can still have a failed `outcome`. Read the result and check the step outcome before deciding what to enforce.
