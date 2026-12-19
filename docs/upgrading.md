# Upgrading od-harness

## Breaking in 0.9

The upcoming 0.9.0-alpha.0 changes two defaults from 0.8.0-alpha.3. To preview them on 0.8.0-alpha.3, set both options below to `true` in their respective configurations and exercise your hook commands and lint. The 0.8 preflight itself does not scan for these changes.

1. On a clean branch with the candidate installed, run `pnpm exec od-harness doctor --upgrade` or `npx --no-install od-harness doctor --upgrade` from the root. Check each script name and source location.
2. **H06**. [Pre-bash](hooks.md) denies an expansion cut off inside a resolved package script. The limit stays at eight, counting nested shells, workspace calls and pre/post hooks. Split the chain or call an inspectable sub-script directly. Preserve any required setup and cleanup. A ninth level can hide a push even when the cutoff text looks harmless.
3. **R2**. With `allowLauncherEnv` enabled, [od/no-process-env](rules/no-process-env.md#require-a-launcher-parameter) now requires the receiver in `const env = options.env ?? process.env` to be a parameter of the nearest function. Replace a top-level, local, captured (including from a class `static {}` block) or factory fallback by passing the environment explicitly or moving the default into a parameter, e.g. `function launch(env = process.env) { /* use env */ }`. Parameter defaults, PATH defaults and child process forwarding still work.
4. Rerun the preflight and project lint, then exercise your actual hook entry points. Fix new violations without adding suppressions or inline disables.

### Temporary opt-outs

Each `false` setting is deprecated. Removal is planned no earlier than 0.10. Ordinary doctor and upgrade doctor warn about these settings. Remove them after migration.

- For H06, merge `"hooks": { "denyDeepPackageScripts": false }` into `.harness/config.json`. In a linked worktree, the preflight uses the registered checkout named by `CLAUDE_PROJECT_DIR` as the launch project. Otherwise it assumes a launch from the primary checkout, if present. Both the launch project and the active checkout must opt out. The keyword fallback can miss commands beyond the cutoff.
- For R2, use `["error", { "allowLauncherEnv": true, "requireLauncherEnvParameter": false }]` for `od/no-process-env` in the matching `.oxlintrc.json` override after `node-runtime`. Keep any custom `registry` in the same tuple.

The read-only scan lists tracked and non-ignored untracked files. It analyzes each package script as a direct invocation in its package directory. It previews JS/TS launcher fallbacks from root `.oxlintrc.json` rules, direct `node-runtime` inclusion, ignore patterns (including directory names such as `legacy` and `vendor/`) and overrides without running plugins. Complex globs, indirect presets, unusual bindings, dynamic commands and extra shell wrappers need separate verification. A finding exits 1. A pattern covered by an explicit opt-out appears as a note without failing the check.

### Measured consumer impact

Compared 0.8.0-alpha.3 (`1512e0ae7893a5016b5f7205a4e7fc687cc221f7`) with the proposed defaults on identical snapshots. The hook evaluated every declared script as `npm run -- '<name>'` from its package directory without executing it. Oxlint 1.96.0 ran the two plugins on tracked JS/TS copies with each consumer's environment rule settings, overrides and ignores, without a suppression baseline. We compared file, line and column. Counts include each branch separately.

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
