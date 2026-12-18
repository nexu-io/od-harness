# Upgrade from 0.7.x to 0.8

Use a clean branch. Save the pre-upgrade commit (`base=$(git rev-parse HEAD)`) and inspect your verify configuration, CI callers and package scripts. Updating the package does not update a pinned reusable workflow. Keep the existing gate settings while testing the migration.

## Install the tools you use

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

## Check the upgrade

Run `pnpm exec od-harness doctor --upgrade` or `npx --no-install od-harness doctor --upgrade`. Append `--clones` or `--unused` for gates run separately. The command reads verify settings and checks the installed harness, exact tool pins (including pnpm catalogs), resolved versions and generated agent files. It prints the repository hook mode. It does not run tools, install packages, rewrite files or contact Codex. Exit 1 indicates findings and exit 2 indicates a usage or environment error.

- For adopt-only repositories, agent setup is optional. Without generated hook, rule or skill markers the preflight skips agent files. If all markers were removed from a previously initialized checkout, use `init --check` to check for missing files.
- For initialized repositories, inspect every listed path. From 0.7.0-alpha.4 to 0.8.0-alpha.1 the generated contract-review reference changed. From 0.7.0-alpha.2 the Codex hook file also changed. Your starting files and target release determine the actual diff.
- For intended updates, run `od-harness init`, review the diff and run `od-harness init --check` for ownership, source and generation checks. Review changed hooks again in Codex `/hooks` and run [ordinary doctor](agent-setup.md#trust-each-checkout) to verify trust. A hook marked active can still run in advisory mode.

Commit the manifest, lockfile and reviewed generated changes. Test a frozen install with the dependency set used by CI and run `npm run verify -- --ci --base "$base"` or `pnpm run verify --ci --base "$base"`. Compare with the saved pre-upgrade commit so new unused dependencies are visible. Exercise any separately enabled gates too. If the base already depended on the harness without a lint baseline, fix new violations in this change. [Ratchet](ratchet.md) forbids creating a baseline during an upgrade.
