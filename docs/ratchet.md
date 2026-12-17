# od-harness ratchet

`od-harness ratchet --base <ref>` compares the working tree with the previous tip on GitHub Actions branch pushes and the merge base of `HEAD` and `<ref>` on PRs. For a local run, `od-harness ratchet --merge-base origin/main` compares with the commit the branch left `origin/main` at (below).

File size is checked independently against the source at the base commit. The legacy size JSON is ignored. [Size](size.md)

Ratchet fails when:

| Check                                         | Fails when                                                                                                                                                                                                                             |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `oxlint-suppressions.json`, existing rule IDs | a rule's total count across all files grows from a positive count at the base, unless the same change upgrades `@opendesignai/harness` ([below](#why-a-config-or-version-change-admits-new-rule-ids)).                                 |
| `oxlint-suppressions.json`, new rule IDs      | a rule appears that the base did not have, unless the harness version declaration changes or `.oxlintrc.json` turns that rule on ([below](#why-a-config-or-version-change-admits-new-rule-ids), both owner-reviewed).                  |
| `oxlint-suppressions.json`, new files         | an entry names a file that the base commit does not have. New files do not get a baseline, also not in the adoption change or together with a new rule ID. A moved file keeps the entry of its old path ([moved files](#moved-files)). |
| lint suppressions, stale entries              | an entry names a file that no longer exists.                                                                                                                                                                                           |
| lint suppressions, new baseline file          | the base commit has no such file, unless the same change adds `@opendesignai/harness` to `package.json` (the adoption change). Upgrading the harness or changing `.oxlintrc.json` does not count.                                      |

A baseline file may only appear in the adoption change: the change that adds `@opendesignai/harness` to `package.json`, where the base lists it in neither `dependencies` nor `devDependencies`. Then the comparison with the base is skipped and reported. Any later change that creates `oxlint-suppressions.json` fails, also one that upgrades the harness or changes `.oxlintrc.json`: a repository that was adopted without a baseline (no existing debt) keeps it that way, and the violations an upgrade or a config change brings are fixed in that change instead of frozen. This does not depend on review, so it holds even when a change is merged without the owner's approval, as long as the caller's workflow keeps `ratchet` on (turning a gate off is a reviewed workflow change).

Paths are read relative to the directory `ratchet` runs in, both in the working tree and at the base commit, so it works from a `working-directory` inside a larger repository. `package.json` is read there too, so the adoption change adds `@opendesignai/harness` to the `package.json` of that directory (the `working-directory` of `gates.yml`, which also holds the lockfile).

## Moved files

Entries may follow a file to a new path; [`od-harness baseline move`](baseline-move.md) rewrites them. `ratchet` accepts an entry for a path the base does not have as a move only when:

- git sees the rename between the base and the working tree: `git diff -M30% -l0 <base>`, over the whole change, at 30% similarity or more (below git's default of 50%, so a file that was also edited still counts) and without git's limit on the number of files it compares (`diff.renameLimit`). Nothing else makes a file a move: an unrelated new file never takes over the debt of a deleted one;
- the old path had an entry in the same baseline at the base and no longer exists (spelled exactly so, also on file systems that ignore case);
- the moved entry holds no more than the old one did per rule, and each old entry moves to one file only.

The same rule total checks apply to moves. Accepted moves are listed in the output (`baseline entry moved from …`); rejected ones say which condition failed.

## Why a config or version change admits new rule IDs

- **The harness version increased.** Existing rule totals may grow only when both versions resolve to exact SemVer versions and the new version is higher, including prerelease precedence. A minor or major release can make an existing rule report more, so the upgrade can include the resulting suppressions for existing files. Ratchet reports the old and new totals and versions.
- **The harness version declaration changed.** This admits every new rule ID.
- **Otherwise, `.oxlintrc.json` can admit a new rule ID.** The rule must be on in the change's effective configuration, at the top level or in an override, and its settings must differ from the base's in severity, options or override `files`. An unrelated edit (an `ignorePatterns` entry, another rule) admits nothing, and neither does restating a rule that a preset or a category already turns on.

The effective configurations come from Oxlint 1.96.0: `oxlint -c <file> --print-config` prints a configuration file with `extends` resolved and categories expanded into rules; `overrides` keep their globs, so an override counts by its `files` and settings. For the base, `ratchet` writes the base commit to a temporary directory (as `unused` does) and links the working tree's `node_modules` into it, so the base's `.oxlintrc.json` extends the installed presets and loads the installed plugins. That is exact because the harness version did not change. If Oxlint cannot print either configuration (it cannot load a plugin, or it is not installed), `ratchet` compares the rule settings written in the two files instead, and says so in the output; then only rules the change sets itself are admitted. Only the file `--lint-config` names counts: nested `.oxlintrc.json` files are separate configurations, which Oxlint prints separately.

In an effective configuration where `options.typeAware` is unset or false, type-aware rules count as off at the top level and in overrides. When either side has type-aware linting off, `ratchet` reads the rule metadata once from `oxlint --rules --format json` to identify those rules. Enabling `options.typeAware` can therefore admit a type-aware rule that a category already listed as enabled. It must still be enabled in the change's effective configuration. If the metadata command fails, `ratchet` reports an environment error.

CI installs the change's dependencies only. Reading the base's configuration with the new harness's presets would make a rule added by the upgrade look enabled at the base. Identifying which rule IDs an upgrade adds needs the rule list of every harness version in the package ([Next steps](../README.md#next-steps)).

New files are excluded from baselines in both version and configuration changes. `.oxlintrc.json`, `package.json` and `pnpm-workspace.yaml` belong to the platform owner in CODEOWNERS. The owner reviews the changes to version declarations and lint configuration that affect baselines.

This condition does not admit a new baseline file: only the adoption change may create one (above), so a repository without baselines cannot gain one through a config change or an upgrade, reviewed or not.

Ratchet reads the version declaration from `dependencies` or `devDependencies` in `package.json`. To compare SemVer versions, it resolves the referenced catalog in the nearest `pnpm-workspace.yaml` on each side. For new rule IDs, it also checks for changes to the lines that name `@opendesignai/harness` in the working tree's nearest `pnpm-workspace.yaml` and the same path at the base. Only the change that adds the harness to `package.json` is the adoption change, also with a catalog.

## Options

```text
--base <ref>            any commit-ish (sha, branch, tag); select one base option
--base-sha <sha>        compare directly with a full commit SHA for a manual run
--merge-base <ref>      for local runs: compare with `git merge-base HEAD <ref>`
--suppressions <path>   default: oxlint-suppressions.json
--lint-config <path>    default: .oxlintrc.json
```

`--merge-base <ref>` compares with the commit where the current branch diverged from `<ref>`. A baseline tightened on the base branch after divergence does not count as growth on the current branch. If the ref is missing or there is no common ancestor, ratchet exits 2. Use `git fetch origin main:refs/remotes/origin/main` to update `origin/main` even in a single-branch clone. Deepen a shallow clone with `git fetch --unshallow` or select the correct integration commit for the checkout. Ratchet reports the comparison SHA in the JSON field `base`. For a release tag already on main or a manual check at its tip, `--base origin/main` and `--merge-base origin/main` can resolve to `HEAD`. CI rejects self-references such as `HEAD` or `@` with either flag. An exact `--base-sha` must be distinct. A Git object read failure exits 2. Only a successful tree lookup can establish that a base file was absent. [Choosing a base in CI](verify.md#choosing-a-base-in-ci)

Exit code 0 means the check passed. Exit code 1 means the check failed. Exit code 2 means a usage or environment error. Usage errors, such as combining `--base` and `--merge-base`, print a one-line diagnostic followed by a prompt to run `od-harness --help`. Environment errors print one line, for example when `--base` cannot resolve (check out with `fetch-depth: 0`), the command runs outside a git work tree, or a baseline is malformed. The base's `oxlint-suppressions.json` is read leniently so a change can repair it. A file that maps to anything but an object in that baseline counts as having no entries. An entry for a new file is reported whatever its counts, also `"count": 0`.

## Refresh the lint baseline

After fixing existing violations, commit the source changes, then run the following in the directory containing the baseline.

```sh
pnpm exec od-harness baseline refresh
git diff -- oxlint-suppressions.json
```

Refresh requires a clean Git worktree, including the index and unignored untracked files. It runs Oxlint with warnings denied before invoking `oxlint --prune-suppressions` on a temporary copy of the working files and existing baseline. The copy includes tracked and unignored untracked files and preserves symbolic links. It links Git-ignored directories and generated JavaScript and TypeScript modules from the working tree so Oxlint can load installed packages and local plugins. It copies the repository's local `.git/info/exclude` file when present so Oxlint applies those exclusions during pruning. Only a successful prune that removes entries or reduces counts replaces the original file. Refresh preserves formatting on a no-op and reports an absent file explicitly. It prints the change in suppressed occurrences, for example `+0 -3 suppressions`. Review and commit the smaller file. Refresh never adds suppressions, creates a baseline or edits source. For a rename, use [baseline move](baseline-move.md) before committing the move.

Exit 0 means the refresh succeeded. A dirty tree or outstanding lint findings stop the preflight with exit 1. Unused disable directives include their location and a suggested edit even during adoption without a baseline. Usage and environment errors exit 2.

Run `od-harness baseline refresh --check` for a read-only check, including on a dirty tree. It exits 1 for lint findings or a baseline that would shrink, including obsolete zero-count entries. With no outstanding lint findings it reports the unused count for an existing baseline. Use `baseline refresh --help` outside a checkout for usage.

When unused counts are the only Oxlint failure, [verify](verify.md) warns by default. Pass `--baseline-slack error` to `verify --ci` to fail lint instead. Ratchet still rejects entries for missing files and unauthorized growth. Direct Oxlint runs retain their own exit codes.

## How to fix a failure

- **A rule's total grew**: restore `oxlint-suppressions.json` from the base, fix the violations Oxlint reports, then run `oxlint --prune-suppressions` (it can only shrink the file). Never run `oxlint --suppress-all` to get a change through.
- **Stale entry**: run `oxlint --prune-suppressions`.
- **New file in the baseline**: restore the entries from the base, fix the violations in the new file, then run `oxlint --prune-suppressions`. For a moved file, run `od-harness baseline move <old path> <new path>` instead; if the move is not accepted, the message names the condition that failed.
- **New baseline file**: delete it and fix what `oxlint` reports. `oxlint --suppress-all` is for the adoption change only.
