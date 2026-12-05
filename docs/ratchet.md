# od-harness ratchet

Baselines may only shrink. `od-harness ratchet --base <ref>` compares the working tree with the base commit (in CI: `"$HARNESS_BASE_REF"`, the PR base). For a local run, `od-harness ratchet --merge-base origin/main` compares with the commit the branch left `origin/main` at (below).

It fails when:

| Check                                    | Fails when                                                                                                                                                                                                                                |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `oxlint-suppressions.json`, per rule     | the total count of any rule ID grew (summed over all files). Debt may move between files as long as the total does not grow.                                                                                                              |
| `oxlint-suppressions.json`, new rule IDs | a rule appears that the base did not have, unless the same change upgrades `@opendesignai/harness` or its `.oxlintrc.json` change turns that rule on ([below](#why-a-config-or-version-change-admits-new-rule-ids); both owner-reviewed). |
| `oxlint-suppressions.json`, new files    | an entry names a file that the base commit does not have. New files do not get a baseline, also not in the adoption change or together with a new rule ID. A moved file keeps the entry of its old path ([moved files](#moved-files)).    |
| both baselines, stale entries            | an entry names a file that no longer exists.                                                                                                                                                                                              |
| `.harness/size-baseline.json`            | an entry was raised, or a file was added (except a [moved file](#moved-files)).                                                                                                                                                           |
| both baselines, new baseline file        | the base commit has no such file, unless the same change adds `@opendesignai/harness` to `package.json` (the adoption change). Upgrading the harness or changing `.oxlintrc.json` does not count.                                         |

A baseline file may only appear in the adoption change: the change that adds `@opendesignai/harness` to `package.json`, where the base lists it in neither `dependencies` nor `devDependencies`. Then the comparison with the base is skipped and reported. Any later change that creates `oxlint-suppressions.json` or `.harness/size-baseline.json` fails, also one that upgrades the harness or changes `.oxlintrc.json`: a repository that was adopted without a baseline (no existing debt) keeps it that way, and the violations an upgrade or a config change brings are fixed in that change instead of frozen. This does not depend on review, so it holds even when a change is merged without the owner's approval, as long as the caller's workflow keeps `ratchet` on (turning a gate off is a reviewed workflow change).

Paths are read relative to the directory `ratchet` runs in, both in the working tree and at the base commit, so it works from a `working-directory` inside a larger repository. `package.json` is read there too, so the adoption change adds `@opendesignai/harness` to the `package.json` of that directory (the `working-directory` of `gates.yml`, which also holds the lockfile).

## Moved files

Entries may follow a file to a new path; [`od-harness baseline move`](baseline-move.md) rewrites them. `ratchet` accepts an entry for a path the base does not have as a move only when:

- git sees the rename between the base and the working tree: `git diff -M30% -l0 <base>`, over the whole change, at 30% similarity or more (below git's default of 50%, so a file that was also edited still counts) and without git's limit on the number of files it compares (`diff.renameLimit`). Nothing else makes a file a move: an unrelated new file never takes over the debt of a deleted one;
- the old path had an entry in the same baseline at the base and no longer exists (spelled exactly so, also on file systems that ignore case);
- the moved entry holds no more than the old one did (per rule, or in lines), and each old entry moves to one file only.

The rule totals are compared as always, so a move never lets a total grow. Accepted moves are listed in the output (`baseline entry moved from …`, `frozen size moved from …`); rejected ones say which condition failed.

## Why a config or version change admits new rule IDs

A rule ID may enter the baseline only in the change that turns the rule on: an owner-reviewed upgrade of `@opendesignai/harness` or change to `.oxlintrc.json`.

- **The harness version changed** (`dependencies` or `devDependencies` of `package.json`; for a pnpm catalog reference, `catalog:`, the harness entries of the nearest `pnpm-workspace.yaml`): every new rule ID is admitted. Which rules an upgrade turns on cannot be told in CI (below).
- **Otherwise, `.oxlintrc.json` changed**: a new rule ID is admitted only when this change turns that rule on. The rule is on in the change's effective configuration, at the top level or in an override, and its settings differ from the base's: another severity or other options, or an override with other `files`. An unrelated edit (an `ignorePatterns` entry, another rule) admits nothing, and neither does restating a rule that a preset or a category already turns on.
- **Neither changed**: no new rule ID is admitted.

The effective configurations come from Oxlint 1.96.0: `oxlint -c <file> --print-config` prints a configuration file with `extends` resolved and categories expanded into rules; `overrides` keep their globs, so an override counts by its `files` and settings. For the base, `ratchet` writes the base commit to a temporary directory (as `unused` does) and links the working tree's `node_modules` into it, so the base's `.oxlintrc.json` extends the installed presets and loads the installed plugins. That is exact because the harness version did not change. If Oxlint cannot print either configuration (it cannot load a plugin, or it is not installed), `ratchet` compares the rule settings written in the two files instead, and says so in the output; then only rules the change sets itself are admitted. Only the file `--lint-config` names counts: nested `.oxlintrc.json` files are separate configurations, which Oxlint prints separately.

In an effective configuration where `options.typeAware` is unset or false, type-aware rules count as off at the top level and in overrides. When either side has type-aware linting off, `ratchet` reads the rule metadata once from `oxlint --rules --format json` to identify those rules. Enabling `options.typeAware` can therefore admit a type-aware rule that a category already listed as enabled. It must still be enabled in the change's effective configuration. If the metadata command fails, `ratchet` reports an environment error.

An upgrade keeps the broader condition: CI installs the change's dependencies only, so the base's configuration would be read with the new harness's presets, a rule the upgrade adds would look enabled at the base already, and the upgrade could not baseline it. Narrowing that case needs the rule list of every harness version in the package ([Next steps](../README.md#next-steps)). Two things keep the remaining room from becoming a way around the gate:

- new files never enter a baseline (above), so new code cannot hide debt behind a new rule ID;
- `.oxlintrc.json`, `package.json` and `pnpm-workspace.yaml` belong to the platform owner in CODEOWNERS, so every change that admits a new rule ID is reviewed by the owner.

This condition does not admit a new baseline file: only the adoption change may create one (above), so a repository without baselines cannot gain one through a config change or an upgrade, reviewed or not.

The version is read from `dependencies` or `devDependencies` in `package.json`. With a pnpm catalog (`"catalog:"`), the lines that name `@opendesignai/harness` in the nearest `pnpm-workspace.yaml` (from the working directory up to the repository root) are compared as well, so a catalog upgrade counts as a version change. Only the change that adds the harness to `package.json` is the adoption change, also with a catalog.

## Options

```text
--base <ref>            any commit-ish (sha, branch, tag); this or --merge-base is required
--merge-base <ref>      for local runs: compare with `git merge-base HEAD <ref>`
--suppressions <path>   default: oxlint-suppressions.json
--lint-config <path>    default: .oxlintrc.json
```

`--merge-base <ref>` works like od-platform's `check-api --merge-base`: the base is `git merge-base HEAD <ref>`, so commits that landed on `<ref>` after the branch left it (a baseline that shrank there) do not show up as growth. When `<ref>` does not resolve (not fetched) or HEAD and `<ref>` share no history (a shallow clone), the check is skipped with a warning and exit code 0. CI passes `--base` (gates.yml), which never skips.

Exit code 0 means the check passed or `--merge-base` skipped it. Exit code 1 means the check failed. Exit code 2 means a usage or environment error. Usage errors, such as combining `--base` and `--merge-base`, print the diagnostic and help text. Environment errors print one line, for example when `--base` cannot resolve (check out with `fetch-depth: 0`), the command runs outside a git work tree, or a baseline is malformed. The base's `oxlint-suppressions.json` is read leniently so a change can repair it. A file that maps to anything but an object in that baseline counts as having no entries. An entry for a new file is reported whatever its counts, also `"count": 0`.

## How to fix a failure

- **A rule's total grew**: restore `oxlint-suppressions.json` from the base, fix the violations Oxlint reports, then run `oxlint --prune-suppressions` (it can only shrink the file). Never run `oxlint --suppress-all` to get a change through.
- **Stale entry**: run `oxlint --prune-suppressions` or `od-harness size --update`.
- **New file in the baseline**: restore the entries from the base, fix the violations in the new file, then run `oxlint --prune-suppressions`. For a moved file, run `od-harness baseline move <old path> <new path>` instead; if the move is not accepted, the message names the condition that failed.
- **New baseline file**: delete it and fix what `oxlint` or `od-harness size` reports. `oxlint --suppress-all` and `od-harness size --init` are for the adoption change only.
- **Size baseline loosened**: restore the entry and move code out of the file.
