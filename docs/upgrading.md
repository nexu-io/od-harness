# Upgrading od-harness

## Upgrade from 0.9.1-alpha.0 to 0.9.1-alpha.1

Pin `@opendesignai/harness@0.9.1-alpha.1`. Generated `init` files are unchanged, so you can skip rerunning `init`. New `adopt` callers use the [updated advisory workflow](adopting.md#advisory-adoption). Review and update an existing caller separately before rerunning `adopt` with the new pin.

When jobs share a name and one fails in an attempt, `history` now lists that failure even if the retry passes. The same example previously produced no output. This advisory leaves exit codes and CI gates unchanged. `doctor` now identifies user-level Claude Code `disableAllHooks` settings. Stop ignores changes to `branch.<name>.base` in shared Git config and still flags remote URL changes.

## Upgrade from 0.9.0-alpha.0 to 0.9.1-alpha.0

This is a patch release with fewer blocked actions and no new reports. Pin `@opendesignai/harness@0.9.1-alpha.0`, run `od-harness init`, review and commit the regenerated `.codex/rules/od-harness.rules`, then run `od-harness init --check` and `od-harness doctor --upgrade`. The old 0.9.0-alpha.0 rules file is stale because it contains the ordinary `git push` prompt, which Codex rejects under `approval_policy=never`. The `gh pr merge` prompt and forbidden rules remain. The reusable workflow pin is unchanged because `gates.yml` is unchanged by this patch.

## Upgrade from 0.8 to 0.9

Pin `@opendesignai/harness@0.9.0-alpha.0` and keep Oxlint 1.96.0 and, if used, oxlint-tsgolint 7.0.2009. Before installing, start on a clean branch and save the current commit for comparison (`base=$(git rev-parse HEAD)`). Updating the package leaves existing workflow pins unchanged.

### Consumer impact

The migration steps below cover 22 of the 27 merged changes since `v0.8.0-alpha.3`. The other five concern repository CI, documentation or tests. No new CI gate runs by default. Existing lint and hook checks can still report or deny more.

- **Generated workflow.** Installing 0.9 leaves an existing caller alone. Rerunning `adopt` with the old workflow pin exits 2 without writing files because the generated caller now pins a different commit. If CI reruns `adopt`, review and update the [advisory caller](adopting.md#advisory-adoption) first.
- **Manifest (#148).** Ratchet now exits 2 for a non-object `package.json` such as `[]`, which could previously pass. Supply a JSON object. A leading UTF-8 BOM is accepted.
- **CI base (#153).** Self-comparisons such as `size --base @@{0}` now exit 2 in CI when the ref resolves to the checkout. Pass a real comparison ref.
- **Test results (#154).** A completed Node test run with an assertion diff containing `exitCode` can now yield `findings` instead of `unverified`. With `verify --ci --advisory`, the report keeps `rawExit: 1` and the process exits 0. Inspect the verdict even when the job succeeds. Incomplete runs still exit 2.

### Breaking in 0.9

Two checks introduced in 0.8.0-alpha.3 now default to on (#137). For a first pass on 0.8.0-alpha.3, set both options below to `true` and exercise your hooks and lint. The 0.8 preflight does not scan for these changes.

Launcher binding detection changed in 0.9 (#155). The 0.8 preview can flag `options!.env ?? process.env` even when `options` is a parameter and miss a captured parameter inside a class `static {}` block. Rerun the preflight, project lint and hooks on 0.9 even if the preview was clean.

1. On a clean branch with 0.9 installed, run `pnpm exec od-harness doctor --upgrade` or `npx --no-install od-harness doctor --upgrade` from the root. Check each script name and source location.
2. **H06**. [Pre-bash](hooks.md) denies an expansion cut off inside a resolved package script on all three agents in both enforcement and advisory modes. The limit stays at eight, counting nested shells, workspace calls and pre/post hooks. Split the chain or call an inspectable sub-script directly. Preserve any required setup and cleanup. A ninth level can hide a push even when the cutoff text looks harmless.
3. **R2**. With `allowLauncherEnv` enabled, [od/no-process-env](rules/no-process-env.md#require-a-launcher-parameter) now requires the receiver in `const env = options.env ?? process.env` to be a parameter of the nearest function. Replace a top-level, local, captured (including from a class `static {}` block) or factory fallback by passing the environment explicitly or moving the default into a parameter, e.g. `function launch(env = process.env) { /* use env */ }`. Parameter defaults, PATH defaults and child process forwarding still work.
4. Rerun the preflight and project lint, then exercise your actual hook entry points. Fix new violations without adding suppressions or inline disables.

### Temporary opt-outs

Each `false` setting is deprecated. Removal is planned no earlier than 0.10. Ordinary doctor and upgrade doctor warn about these settings. Remove them after migration.

- For H06, merge `"hooks": { "denyDeepPackageScripts": false }` into `.harness/config.json`. In a linked worktree, the preflight uses the registered checkout named by `CLAUDE_PROJECT_DIR` as the launch project. Otherwise it assumes a launch from the primary checkout, if present. Both the launch project and the active checkout must opt out. The keyword fallback can miss commands beyond the cutoff.
- For R2, use `["error", { "allowLauncherEnv": true, "requireLauncherEnvParameter": false }]` for `od/no-process-env` in the matching `.oxlintrc.json` override after `node-runtime`. Keep any custom `registry` in the same tuple.

The read-only scan lists tracked and non-ignored untracked files. It analyzes each package script as a direct invocation in its package directory. It previews JS/TS launcher fallbacks from root `.oxlintrc.json` rules, direct `node-runtime` inclusion, ignore patterns (including directory names such as `legacy` and `vendor/`) and overrides without running plugins. Complex globs, indirect presets, unusual bindings, dynamic commands and extra shell wrappers need separate verification. A finding exits 1. A pattern covered by an explicit opt-out appears as a note without failing the check.

### Check installed hooks

Exercise the [hook rules](hooks.md) with representative inputs before rolling out the upgrade. A denial stops the tool before it runs.

- **Git arguments and previews (#141).** Quote expansions through the subcommand position, even for reads such as `git -C "$DIR" status`. An unquoted expansion can inject options. A dynamic source with an empty destination can expand to a matching push. Only a static dry run without a remote program skips target and followed-tag checks. Dynamic arguments, a later `--no-dry-run`, `--exec` or `--receive-pack` can bring those checks back.
- **Push destinations (#142).** A source alone can push elsewhere through `remote.<name>.push` or upstream tracking. The hook checks the mapped branch or tag and denies ambiguous mappings, including wildcard or short mappings, and source-only pushes from remote Codex workspaces. Even an unmapped local branch can be denied. In `git -C "$DIR" push --no-follow-tags origin topic`, the dynamic directory hides the push configuration. In a known directory, an entry such as `remote.origin.push=HEAD` also prevents the hook from ruling out a remap of `topic`. Specify the intended destination, for example `git push --no-follow-tags origin HEAD:refs/heads/topic` for a branch alone. Git boolean settings such as `mirror` and `followTags` include numeric forms. Failed or malformed Git reads and more than 10,000 distinct retained remote objects during tag checks can block a push. Push from a newly created checkout in a separate call.
- **GitHub CLI (#147).** Short flag clusters now expose gated flags. An attached expansion such as `-t"$TITLE"` can shift arguments when empty. The hook denies ambiguous PR writes and reviews, release creation, workflow runs, reruns and possible API writes, including dynamic GraphQL queries. Even a later word like `merge` can trigger the check if the command position can shift. Use `--flag=value` to remove option ambiguity. The hook must still be able to [inspect the message](hooks.md#message-attribution). An unresolved `--title="$TITLE"` can still be denied. Use a literal such as `--title="Fix typo"`.
- **Baseline writes (#146, #151).** Dynamic subcommands that could select `adopt`, Git redirection that obscures the target and direct Node invocations of installed harness or Oxlint entry points now face baseline protection. Use a literal command in the intended checkout. The hook recognizes canonical prunes and verified baseline moves. Keep file modes and counts intact on moves and run ratchet. Without a tool call ID, an invalid `baseline move` such as one that increases a suppression count can now trigger a protected-file notice at PostToolUse. Stop still checks the change.
- **Input checks (#138, #139, #140, #144, #158).** The hook inspects scripts even after repeated UTF-8 BOMs and denies I/O failures during workspace lookup. Incomplete Git directory or new-file listings, vanished untracked paths and truncated reused commit or note bodies can block checks. Even a complete non-UTF-8 message reused with `git commit -C` can be denied if decoding changes its byte length. Supply the message as inspectable UTF-8 text. Codex rejects Claude-only `NotebookEdit` on both pre-tool routes. Script depth denials appear as `script-depth-deny` and count toward `opaque-deny` in aggregate reports.
- **Warnings (#140, #143, #151).** SessionStart warns about unreadable or malformed pnpm catalogs. PostToolUse preserves distinct linked-worktree and remote warnings. Stop can report `NOT VERIFIED` when changes arrive during verification. Rerun verification on the final tree.

### Check configuration and CI

- **Strict verification (#156).** [Verify](verify.md) with `--ci` and any of `--strict-checks`, `--advisory` or `--result-file` now rejects unknown top-level keys in `.harness/config.json` (exit 2). Correct typos such as `verfy`. Doctor, upgrade doctor and `init --check` warn about unknown top-level and `hooks.*` keys. Unknown hook keys alone do not fail strict verify. Upgrade doctor also warns about generated drift when only feature-intake skills or the sandbox record remain.
- **Launcher configuration (#152).** Run `od-harness config-check` even from a subdirectory to check the repository root. It can expose dropped root options and now notes an ineffective `requireLauncherEnvParameter` without `allowLauncherEnv`. Keep both options and any custom registry together.
- **Comparison bases (#153).** [CI checks](verify.md#choosing-a-base-in-ci), including standalone clones and unused, reject self-references such as `HEAD~0` or a HEAD reflog expression resolving to the checkout (exit 2). Fetch the comparison history. Use the previous tip on branch pushes. An explicit integration ref such as `origin/main` can still have HEAD as its merge base on a release tag. Exact and implicit event bases must be distinct. Bare size commands inherit the resolved base from local verify too.
- **Lint growth (#149).** Give [compare](compare.md) original Oxlint JSON from both snapshots. Verify or other gate reports and invalid counts now fail validation. Rename detection ignores Git's rename limit. Counts move to the destination only, so findings still reported at the old path can count as new. Growth is sorted by file and rule.
- **CI results (#145, #154).** Incomplete Node or Vitest runs retain runner errors in strict verification (exit 2). Put output options before `--` and supply a real result path so argument failures can produce an `unverified` report.
- **Reusable workflow (#157).** Only standalone od-harness gates with `strict-results: true` and `use-verify: false` reject malformed or inconsistent gate JSON such as non-array `notes` with exit 2. This validation does not apply to verify, Oxlint or extra commands. The workflow downloads the comparison resolver only with `resolve-comparison-base: true`. Each download attempt has a 30-second timeout and errors identify the failed file. `strict-results` and `resolve-comparison-base` both default to `false`.
- **Other diagnostics (#148, #160).** If adoption finds a dependency without a baseline, check ignored paths and fix violations before retrying. OpenAPI YAML diagnostics now point to the effective parameter, payload or schema field. Check location-based annotations.

Run `od-harness verify --ci --base "$base"` against the saved commit with your usual CI flags, then test the same frozen install and hook entry points your team uses.

### Measured consumer impact

Compared 0.8.0-alpha.3 (`1512e0ae7893a5016b5f7205a4e7fc687cc221f7`) with the proposed defaults during the pre-release study on identical snapshots. The hook evaluated every declared script as `npm run -- '<name>'` from its package directory without executing it. Oxlint 1.96.0 ran the two plugins on tracked JS/TS copies with each consumer's environment rule settings, overrides and ignores, without a suppression baseline. We compared file, line and column. Counts include each branch separately.

| Consumer    | Branch    | Commit                                     | Script entries | JS/TS files | New pre-bash denies (H06) | New od/no-process-env reports (R2) | Locations and fixes |
| ----------- | --------- | ------------------------------------------ | -------------: | ----------: | ------------------------: | ---------------------------------: | ------------------- |
| opengame    | main      | `fb95ff48b75f1d9ac7d967af7df90d570a6d5796` |            116 |        4815 |                         0 |                                  0 | None                |
| opengame    | pilot/mfe | `715e6b264c0cf1cbd20a185672118777d19fb7ba` |            116 |        4815 |                         0 |                                  0 | None                |
| od-platform | main      | `6216f5e3ad5286c4e2c522b4a31ec2df110796f3` |             48 |         806 |                         0 |                                  0 | None                |
| openmotion  | pilot/mfe | `453eba4db4e199346055466ebe20306e2fe153c1` |             80 |        3693 |                         0 |                                  0 | None                |
| opentv      | main      | `26d8969decf6eea31f0fc8e2f7b6ad3b07fc5ca9` |             49 |        1156 |                         0 |                                  0 | None                |

Only OpenTV enabled `node-runtime`. In `desktop/src/sidecar.ts:28`, `options` is a defaulted parameter of `resolveSidecarRuntimeBinary` (line 22). The fallback and the alias read on line 29 pass in both runs. Zero means no additional findings for these inputs. Existing diagnostics and commands assembled at runtime are outside this comparison.

## Upgrade from 0.7.x to 0.8

Use a clean branch. Save the pre-upgrade commit (`base=$(git rev-parse HEAD)`) and inspect your verify configuration, CI callers and package scripts. Updating the package does not update a pinned reusable workflow. Keep the existing gate settings while testing the migration.

### Install the tools you use

Pin the reviewed harness release and its matching Oxlint peer following [installation](adopting.md#1-install). For 0.8.0-alpha.3, use Oxlint 1.96.0 and, for the type-aware preset, oxlint-tsgolint 7.0.2009. The preflight below requires 0.8.0-alpha.2 or later. Review the consumer impact for [alpha.2](../README.md#consumer-impact-1) and [alpha.3](../README.md#consumer-impact) before upgrading CI or installed hooks.

In 0.8, the harness stops installing the following tools. Both gates default to off. Check direct commands and workflow inputs as well as `verify.clones` and `verify.unused`.

| Enabled gate | Exact devDependency |
| ------------ | ------------------- |
| clones       | `jscpd@5.4.3`       |
| unused       | `knip@6.50.0`       |

For both, run `npm install -D -E jscpd@5.4.3 knip@6.50.0` or `pnpm add -D -E jscpd@5.4.3 knip@6.50.0`. Omit tools you do not use. To keep a different knip, substitute `od-harness-knip@npm:knip@6.50.0` for the knip argument. A declared alias takes precedence. See [alias setup and owner review](unused.md#using-another-knip-version).

Make the harness invocation visible to knip. Merge this entry into `package.json` and use it to run verification. Preserve existing scripts. Without a visible invocation, `unused` can flag the new jscpd dependency when comparing with the old base.

```json
{
  "scripts": {
    "verify": "od-harness verify"
  }
}
```

### Check the upgrade

Run `pnpm exec od-harness doctor --upgrade` or `npx --no-install od-harness doctor --upgrade`. Append `--clones` or `--unused` for gates run separately. The command reads verify settings and checks the installed harness, exact tool pins (including pnpm catalogs), resolved versions and generated agent files. It prints the repository hook mode. It does not run tools, install packages, rewrite files or contact Codex. Exit 1 indicates findings and exit 2 indicates a usage or environment error.

- For adopt-only repositories, agent setup is optional. Without a generated launcher, the Codex rules or an `od-pre-pr-review` skill the preflight skips agent files. If only an `od-feature-intake` skill or the sandbox record remains, it compares the generated files but reports drift as warnings and keeps the exit code. If all markers were removed from a previously initialized checkout, use `init --check` to check for missing files.
- For initialized repositories, inspect every listed path. From 0.7.0-alpha.4 to 0.8.0-alpha.1 the generated contract-review reference changed. From 0.7.0-alpha.2 the Codex hook file also changed. Your starting files and target release determine the actual diff.
- For intended updates, run `od-harness init`, review the diff and run `od-harness init --check` for ownership, source and generation checks. Review changed hooks again in Codex `/hooks` and run [ordinary doctor](agent-setup.md#trust-each-checkout) to verify trust. A hook marked active can still run in advisory mode.

Commit the manifest, lockfile and reviewed generated changes. Test a frozen install with the dependency set used by CI and run `npm run verify -- --ci --base "$base"` or `pnpm run verify --ci --base "$base"`. Compare with the saved pre-upgrade commit so new unused dependencies are visible. Exercise any separately enabled gates too. If the base already depended on the harness without a lint baseline, fix new violations in this change. [Ratchet](ratchet.md) forbids creating a baseline during an upgrade.
