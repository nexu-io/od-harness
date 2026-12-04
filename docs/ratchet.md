# od-harness ratchet

Baselines may only shrink. `od-harness ratchet --base <ref>` compares the working tree with the base commit (in CI: `"$HARNESS_BASE_REF"`, the PR base).

It fails when:

| Check                                    | Fails when                                                                                                                                                                                                                             |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `oxlint-suppressions.json`, per rule     | the total count of any rule ID grew (summed over all files). Debt may move between files as long as the total does not grow.                                                                                                           |
| `oxlint-suppressions.json`, new rule IDs | a rule appears that the base did not have, unless `.oxlintrc.json` or the `@opendesignai/harness` version in `package.json` changed in the same change (both are owner-reviewed).                                                      |
| `oxlint-suppressions.json`, new files    | an entry names a file that the base commit does not have. New files do not get a baseline, also not in the adoption change or together with a new rule ID. A moved file keeps the entry of its old path ([moved files](#moved-files)). |
| both baselines, stale entries            | an entry names a file that no longer exists.                                                                                                                                                                                           |
| `.harness/size-baseline.json`            | an entry was raised, or a file was added (except a [moved file](#moved-files)).                                                                                                                                                        |
| both baselines, new baseline file        | the base commit has no such file, unless the same change adds `@opendesignai/harness` to `package.json` (the adoption change). Upgrading the harness or changing `.oxlintrc.json` does not count.                                      |

A baseline file may only appear in the adoption change: the change that adds `@opendesignai/harness` to `package.json`, where the base lists it in neither `dependencies` nor `devDependencies`. Then the comparison with the base is skipped and reported. Any later change that creates `oxlint-suppressions.json` or `.harness/size-baseline.json` fails, also one that upgrades the harness or changes `.oxlintrc.json`: a repository that was adopted without a baseline (no existing debt) keeps it that way, and the violations an upgrade or a config change brings are fixed in that change instead of frozen. This does not depend on review, so it holds even when a change is merged without the owner's approval, as long as the caller's workflow keeps `ratchet` on (turning a gate off is a reviewed workflow change).

Paths are read relative to the directory `ratchet` runs in, both in the working tree and at the base commit, so it works from a `working-directory` inside a larger repository. `package.json` is read there too, so the adoption change adds `@opendesignai/harness` to the `package.json` of that directory (the `working-directory` of `gates.yml`, which also holds the lockfile).

## Moved files

Entries may follow a file to a new path; [`od-harness baseline move`](baseline-move.md) rewrites them and records the move in `.harness/moves.json`. `ratchet` accepts an entry for a path the base does not have as a move only when:

- git sees the rename between the base and the working tree (git's default of 50% similarity), or `.harness/moves.json` declares the move in this change (declarations the base already has do not count) and git pairs the two files at 30% similarity, comparing the two paths only (`git diff --find-renames=30% <base> -- <old> <new>`): an unrelated new file never takes over the debt of a deleted one, declared or not;
- the old path had an entry in the same baseline at the base and no longer exists (spelled exactly so, also on file systems that ignore case);
- the moved entry holds no more than the old one did (per rule, or in lines), and each old entry moves to one file only.

The rule totals are compared as always, so a move never lets a total grow. Accepted moves are listed in the output (`baseline entry moved from …`, `frozen size moved from …`); rejected ones say which condition failed.

## Why a config or version change admits new rule IDs

The condition follows the harness plan: a rule ID may enter the baseline only in a change that also changes `.oxlintrc.json` or the `@opendesignai/harness` version in `package.json`. The ratchet does not check whether that change is what enabled the rule. Two things keep this from becoming a way around the gate:

- new files never enter a baseline (above), so new code cannot hide debt behind a new rule ID;
- `.oxlintrc.json` and `package.json` belong to the platform owner in CODEOWNERS, so every change that admits a new rule ID is reviewed by the owner.

This condition does not admit a new baseline file: only the adoption change may create one (above), so a repository without baselines cannot gain one through a config change or an upgrade, reviewed or not.

A narrower condition, "the rule is off at the base and on in the change", would need the effective configuration of both commits. Oxlint 1.96.0 prints the merged configuration (`oxlint --print-config`), but only for the configuration file of the directory it runs in (nested `.oxlintrc.json` files are separate), with `overrides` as unevaluated glob lists, and it resolves `extends` through `./node_modules/@opendesignai/harness/presets/…`. CI installs the dependencies of the change only, so the base's configuration would be read with the new harness's presets: a rule that an upgrade adds would look enabled at the base already, and the upgrade could not baseline it. The condition therefore stays as above.

The version is read from `dependencies` or `devDependencies` in `package.json`. With a pnpm catalog (`"catalog:"`) the version lives in `pnpm-workspace.yaml`, so an upgrade does not count as a version change there; it admits new rule IDs only together with a change to `.oxlintrc.json`.

## Options

```text
--base <ref>            required; any commit-ish (sha, branch, tag)
--suppressions <path>   default: oxlint-suppressions.json
--lint-config <path>    default: .oxlintrc.json
```

Exit codes: 0 pass, 1 a check failed, 2 usage error (for example an unknown ref; check out with `fetch-depth: 0`).

## How to fix a failure

- **A rule's total grew**: restore `oxlint-suppressions.json` from the base, fix the violations Oxlint reports, then run `oxlint --prune-suppressions` (it can only shrink the file). Never run `oxlint --suppress-all` to get a change through.
- **Stale entry**: run `oxlint --prune-suppressions` or `od-harness size --update`.
- **New file in the baseline**: restore the entries from the base, fix the violations in the new file, then run `oxlint --prune-suppressions`. For a moved file, run `od-harness baseline move <old path> <new path>` instead; if the move is not accepted, the message names the condition that failed.
- **New baseline file**: delete it and fix what `oxlint` or `od-harness size` reports. `oxlint --suppress-all` and `od-harness size --init` are for the adoption change only.
- **Size baseline loosened**: restore the entry and move code out of the file.
