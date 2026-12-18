# Compare lint counts

`od-harness compare` is an opt-in lint check. It does not run or change
[verify](verify.md). Keep [ratchet](ratchet.md) and the other required checks
enabled, including suppression growth and new-file suppressions.

## Prepare the reports

Run from the repository root with full history and the PR head checked out.
Use the same target ref as `verify --ci --base`. For a normal topic branch,
the two snapshots are `git merge-base HEAD origin/main` and `git rev-parse HEAD`.
Use the [CI comparison base](verify.md#choosing-a-base-in-ci) for synthetic merges.

In disposable checkouts of both snapshots, leave out `oxlint-suppressions.json`
and run `oxlint --deny-warnings --format json` from each root. Save stdout
outside the trees as `base.json` and `head.json`. Use identical versions,
configuration and full scan scope. Check both processes completed successfully
or returned 1 with lint findings. Keep the original checkout intact for verify.

Oxlint JSON has no commit identity or proof of scan coverage. The caller must
associate reports with the right commits. Suppressed, partial or stale reports
can hide growth. Use root-relative filenames. A file-level parse error counts
under its own category, separately from unused disable directives.

## Shadow a change

Save the current `od-harness verify --ci --base origin/main --format json`
output, preserving its exit status for CI. Then run the following command
with paths to the three reports.

```sh
od-harness compare --base origin/main --base-report base.json \
  --head-report head.json --side-by-side verify.json
```

The JSON result includes the resolved `base` and `head` and three decisions.

- `verify` lists the actual failed checks and their diagnostic locations.
- `incremental.growth` lists each growing file and rule, sorted by file and
  then rule, with `before`, `after` and `added` counts. Its `blocked` flag covers lint growth alone.
- `withIncrementalLint` projects which checks would fail if only the lint
  check were replaced. It preserves failures such as size and ratchet.

Shadow mode exits 0 for either decision. Omit `--side-by-side verify.json` to
enforce lint growth alone (exit 1 for growth, 0 otherwise). Both modes exit 2
for usage errors, unreadable or invalid reports, file-less diagnostics, a
mismatched verify base or an unavailable Git comparison. A report with
`checks` or `ok` (the JSON of `verify` or another `od-harness` gate) is not an
Oxlint report, and neither is one whose `number_of_files` or `number_of_rules`
is set to something other than a non-negative integer or `null` (Oxlint
reports `"number_of_rules": null` when nested configurations take part in the
scan).

A file going from two hits to three for one rule adds one, even if all
three locations changed. Equal-count replacements pass. Fixes in another
file or under another rule cannot offset growth. A Git rename
(`git diff -M -l0` between the committed snapshots, without Git's
`diff.renameLimit`) carries the old counts to the new path. A head report
that still lists the old path gets no credit for it there. Copies and
transfers between existing files get no such credit.
