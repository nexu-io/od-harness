# Adopting od-harness in a repository

For an optional PR check, follow [Install](#1-install) and [Start with advice](#start-with-advice). For enforcement, follow steps 1–5.

The goal of the enforcement change: lint, size budget, baseline ratchet and the incremental duplication (jscpd) and unused-code (knip) checks run in CI as the single required check `harness-gates / harness-gates`; all existing debt is frozen in baselines or tolerated by comparison with the base commit, and only new violations fail.

## 1. Install

Install from the public npm registry, `alpha` dist-tag, and pin both packages exactly. Oxlint must be the version od-harness is tested with (its `peerDependencies`).

```sh
pnpm add -D --save-exact @opendesignai/harness@alpha oxlint@1.96.0
# or: npm install -D --save-exact @opendesignai/harness@alpha oxlint@1.96.0
```

pnpm 12 checks every version it installs against `minimumReleaseAge` (1,440 minutes unless the repository sets it): a version published more recently needs an entry in `minimumReleaseAgeExclude` in `pnpm-workspace.yaml`, and CI's frozen install checks the lockfile against both. To adopt or upgrade to an od-harness release within that window, install the exact version and commit its entry, for example `"@opendesignai/harness@0.9.1-alpha.1"`. Under pnpm's built-in setting, which is not strict, `pnpm install` writes the entry itself; a repository that sets `minimumReleaseAge` approves it at pnpm's prompt or adds it by hand. The entry can go once the release is older than the window; the pnpm documentation describes these settings.

Releases are published to npm under the `opendesignai` organization with the `alpha` dist-tag, by the release workflow through npm trusted publishing ([README, Versioning](../README.md#versioning)). To try an unreleased change, run `pnpm pack` in an od-harness checkout and install the tarball it writes (never the checkout itself, which has `catalog:` and `workspace:` specifiers), for example `"@opendesignai/harness": "file:vendor/opendesignai-harness-0.9.1-alpha.1.tgz"`.

Add a `.node-version` file if the repository does not have one; CI sets up Node from it.

## Start with advice

After installing a harness version that includes `adopt`, run one command at the root of a clean Git checkout on the adoption branch.

```sh
pnpm exec od-harness adopt --preset product
# or: npx --no-install od-harness adopt --preset product
```

Omit `--preset` for `base` alone. Repeat it to append presets in order. OpenTV used `product`. For a shared shell like OpenGame, choose `platform-boundary` and configure the shell and product paths in [step 2](#2-configure-oxlint). Install the backend first for [type-aware linting](#type-aware-linting).

Before writing, `adopt` checks the selected presets and requires `oxlint-tsgolint@7.0.2009` with its platform binary for `type-aware`, even with an existing baseline.

When the baseline is absent, fetch the integration branch first. The command checks the merge base with `--base <ref>`, then `OD_HARNESS_BASE`, defaulting to `origin/main`. For example, use `adopt --base origin/trunk` when targeting trunk. A missing comparison stops generation. Restore any baseline deleted since that point. If the base already depends on the harness without a baseline, the command runs unsuppressed lint. Fix any reported violations and retry. A clean upgrade writes the configs and caller without adding a baseline, as required by [ratchet](ratchet.md).

For first adoption that adds the harness dependency, the command writes `.oxlintrc.json`, `.harness/config.json`, `oxlint-suppressions.json` and `.github/workflows/harness-advice.yml`. It runs Oxlint with `--suppress-all` once and prints the violation count. If Oxlint cannot generate a baseline, `adopt` removes the unchanged lint config it just created so you can retry with different presets. Repeating the same command preserves the baseline even if new violations appear. Different existing configs or caller content stop generation before any writes. Use the manual steps below to integrate custom files.

Review the following before opening the adoption PR.

- Run Oxlint and [remove unused and blanket disable comments](#3-clean-up-what-cannot-be-baselined). A successful generation can still print diagnostics that cannot be suppressed. Review the baseline for newly exposed debt after cleanup.
- Check the build, vendor and dependency exclusions. Review i18n, generated files, API clients and other directory or file exemptions with the owner. Run `oxlint --prune-suppressions` after narrowing scope.
- Adjust `verify.base` from `origin/main` if needed. CI uses the PR base and checks lint scope, lint, size and ratchet. Clones and unused code are off. Before enabling `verify.clones` or `verify.unused`, [install the pinned jscpd or knip version and review exclusions](#3a-configure-the-incremental-checks). Include the exact dependency pins, lockfile and `.node-version` in the change.
- Leave `harness-advice / harness-gates` optional. The generated caller pins a full commit SHA. Keep the [advisory input](https://github.com/nexu-io/od-harness/pull/90) and [stale suppression handling](https://github.com/nexu-io/od-harness/pull/91) when updating the pin. See [advisory adoption](#advisory-adoption) for findings, setup failures and the later switch to enforcement.

`adopt` leaves Git staging, commits, GitHub settings and agent configuration to you. Skip `init` and `init --check` for this trial. The latter validates generated agent files and requires CODEOWNERS coverage. See [agent setup](agent-setup.md) if you choose to install hooks later.

## 2. Configure Oxlint

Create `.oxlintrc.json` at the repository root:

```json
{
  "$schema": "./node_modules/oxlint/configuration_schema.json",
  "extends": [
    "./node_modules/@opendesignai/harness/presets/base.json",
    "./node_modules/@opendesignai/harness/presets/platform-boundary.json"
  ],
  "ignorePatterns": ["**/dist/**", "**/build/**", "**/vendor/**", "studio/src/i18n/**"],
  "rules": {
    "od/no-shell-imports-product": [
      "error",
      {
        "shell": ["studio/src/"],
        "product": ["studio/src/motion/game/", "studio/src/super-agent/gamePublish/"],
        "aliases": { "@/": "studio/src/" }
      }
    ],
    "od/no-raw-storage": ["error", { "wrapper": "studio/src/utils/safeStorage.ts" }]
  },
  "overrides": [
    { "files": ["studio/src/utils/safeStorage.ts"], "rules": { "od/no-raw-storage": "off" } },
    {
      "files": ["gateway/**", "server.ts"],
      "rules": { "od/no-api-path-literal": "off", "od/no-raw-fetch": "off" }
    }
  ]
}
```

- Presets: always `base`; add `platform-boundary` where shell and product code share the repository (od-platform, the openmotion pilot branch, opengame); add `product` in product packages.
- Extend `node-runtime` after `base` for Node launchers. In 0.9, `const env = options.env ?? process.env` requires an `options` parameter of the nearest function. See [launcher options](rules/no-process-env.md#require-a-launcher-parameter) for the paths and temporary override.
- `od/no-product-literal` and `od/no-product-token` default to the full product names (`opengame`, `openmotion`), because the short IDs `game` and `motion` are also ordinary words in product code. Platform repositories that use the short IDs as product identities (manifest `name`, `/api/<name>/`) configure both rules under `rules` in the root lint config.

  ```json
  {
    "od/no-product-literal": [
      "error",
      { "products": ["opengame", "openmotion", "game", "motion"] }
    ],
    "od/no-product-token": ["error", { "products": ["opengame", "openmotion", "game", "motion"] }]
  }
  ```

- `react-compiler`: add `./node_modules/@opendesignai/harness/presets/react-compiler.json` after `base` in `extends`. od-platform extends it from the start. A product repository adds it in the change that turns React Compiler on. The preset enables the eight compiler correctness rules that `base` disables, plus `react/unsupported-syntax`. See [ADR 0002](decisions/0002-react-compiler-rules.md).
- With `categories.suspicious: "error"`, `base` keeps `react/exhaustive-effect-dependencies`, `react/hooks`, and `react/memo-dependencies` off. That category still enables `react/capitalized-calls`. For direct opt-in and factory exceptions, see [optional `react/capitalized-calls`](decisions/0002-react-compiler-rules.md#optional-reactcapitalized-calls).
- `type-aware`: opt in after `base` once lint can resolve your project's types. See [Type-aware linting](#type-aware-linting).
- `extends` takes file paths, not package names, so keep the `./node_modules/…` prefix.
- The base preset reports unused disable directives as errors (`options.reportUnusedDisableDirectives`) and fails the run on warnings (`options.denyWarnings`); there is no need to repeat either here. A rule this file sets to `"warn"` therefore fails the run like an error: during adoption, baseline its findings or turn it off rather than leave it at `warn`.
- The base preset already turns `od/no-cjk-literal` off in tests and fixtures (`*.test.*`, `*.spec.*`, `__tests__/`, `__fixtures__/`, `fixtures/`). Exclude the repository's own i18n catalog, as `ignorePatterns` does above.
- Exemptions are `overrides` entries in this file. The file belongs to the platform owner (CODEOWNERS); every exemption is reviewed there, never inline.
- CODEOWNERS also gives the platform owner `package.json` (the harness version), `.harness/config.json` and the knip configuration (step 3a). `od-harness ratchet` allows existing rule totals to grow only in the harness upgrade change. New rule IDs may enter an existing baseline when upgrading the harness or when a change to `.oxlintrc.json` turns them on. Give the platform owner `pnpm-workspace.yaml` too if a pnpm catalog holds the harness version. A new baseline file is allowed only in the adoption change ([ratchet](ratchet.md#why-a-config-or-version-change-admits-new-rule-ids)).
- Run Oxlint from the repository root: path options (`shell`, `product`) are relative to the working directory.

Add scripts:

```json
{
  "scripts": {
    "lint": "oxlint --deny-warnings",
    "size": "od-harness size",
    "ratchet": "od-harness ratchet --base origin/main",
    "clones": "od-harness clones --base origin/main",
    "unused": "od-harness unused --base origin/main"
  }
}
```

The scripts also tell knip that `oxlint` and `@opendesignai/harness` are in use, so `od-harness unused` does not report the two new devDependencies in the adoption change.

### Typed configuration

Oxlint 1.96.0 supports `oxlint.config.ts` and exports its own `defineConfig` and `OxlintConfig` for it. That format takes configuration objects in `extends`. The harness export builds on Oxlint's `Oxlintrc` type for JSON and reuses the `od/*` rule option types for both top-level rules and overrides. The `presets` object gives you checked preset names and paths relative to the repository root.

For optional TypeScript checking, put a script such as `lint-config.mts` at the root and include it in your TypeScript check.

```ts
import { presets, type OxlintConfig } from "@opendesignai/harness/config";

const config = {
  extends: [presets.base, presets["platform-boundary"]],
  rules: {
    "od/no-shell-imports-product": [
      "error",
      { shell: ["studio/src/"], product: ["studio/src/motion/game/"] },
    ],
  },
} satisfies OxlintConfig;

console.log(JSON.stringify(config, null, 2));
```

After type-checking, run `node lint-config.mts > .oxlintrc.json` from the repository root and commit the JSON output. Both `lint-scope` and `ratchet` expect the root `.oxlintrc.json` by default. `lint-scope` rejects files named `oxlint.config.*`, and the fallback used by `ratchet --lint-config` when Oxlint cannot print a config reads JSON.

If you also commit `lint-config.mts` and run `od-harness unused`, register the file as a knip entry point. Add `"lint:config": "node lint-config.mts > .oxlintrc.json"` under `scripts` in `package.json`, or add `lint-config.mts` to `entry` in `knip.json`. Without an entry point, `unused` reports the script as a new unused file.

### Testing and strict types

Add either or both optional presets after `base` in the root `.oxlintrc.json`:

```json
{
  "extends": [
    "./node_modules/@opendesignai/harness/presets/base.json",
    "./node_modules/@opendesignai/harness/presets/testing.json",
    "./node_modules/@opendesignai/harness/presets/strict-types.json"
  ]
}
```

- `base` already checks TypeScript directives. It reports `@ts-ignore`, `@ts-nocheck`, and `@ts-expect-error` without a description. Use a described `@ts-expect-error` for a deliberate negative type test. `@ts-check` is allowed.
- `testing` reports skipped and focused Vitest tests. It explicitly turns off the other Vitest rules inherited from `correctness`, including `vitest/expect-expect`. Keep any Vitest rules your repository explicitly enables in its root `rules` or in a preset listed after `testing`. Oxlint uses the last `extends` entry for conflicting settings, then applies root `rules`. Additional categories selected by the repository can enable Vitest rules in those categories.
- `strict-types` reports any explicit TypeScript `any`. It runs with the ordinary Oxlint binary and can be adopted independently of `type-aware`.

On the three pilot snapshots, the new `base` check and `testing` each added zero diagnostics. `strict-types` reported 1,691 violations of `typescript/no-explicit-any` in opengame, 203 in openmotion, and zero in od-platform. Nine previously unused disable directives in each product snapshot began suppressing the rule, so total diagnostics increased by 1,682 in opengame and 194 in openmotion. Measure the final configuration in your repository to size the adoption change. Fix the findings, or record the newly enabled rules in an existing baseline as part of the reviewed configuration change. Repositories that adopted without a baseline fix the findings in that change. [ADR 0005](decisions/0005-test-weakening-rules.md) · [Ratchet rules](ratchet.md#why-a-config-or-version-change-admits-new-rule-ids)

### Type-aware linting

Install the exact backend version as a direct dev dependency when opting in. The harness declares it as an optional peer. Oxlint exits with status 1 if it cannot find the backend executable. Oxlint 1.95 and 1.96 require tsgolint 7.0.2008 or later. Every harness PR that upgrades Oxlint must upgrade the tsgolint pin in the same PR.

```sh
pnpm add -D --save-exact oxlint-tsgolint@7.0.2009
# or: npm install -D --save-exact oxlint-tsgolint@7.0.2009
```

Add `./node_modules/@opendesignai/harness/presets/type-aware.json` to the root `.oxlintrc.json`'s `extends` array after `base`. The preset sets `options.typeAware: true` for ordinary lint, hooks and baseline generation. It enables `typescript/no-floating-promises`, `typescript/no-misused-promises` and `typescript/await-thenable` as errors.

1. **Resolve cross-package types on a clean checkout.** Point `compilerOptions.paths` at workspace package sources, or add a `"source"` condition to package `exports` and enable it with `customConditions: ["source"]`. If lint reads built `.d.ts` files instead, build before lint in CI and locally. With `gates.yml`, a caller can set `lint: false` and put `pnpm build && pnpm exec oxlint --deny-warnings --format github` on one line in `commands`. Without source mappings or built declarations, unresolved types can silently hide violations.
2. **Make TS 7 compiler options explicit.** Give tsgolint a root `tsconfig.json` that covers the linted projects. A solution config can use `"files": []` and reference the frontend and backend configs. Set `rootDir` to the common source root when a project spans directories. TypeScript 7 defaults to an empty `types` list and enables `strict`, so list needed ambient types explicitly and set `strict` to the intended value for each project. In the product snapshots, tracking needed `rootDir: ".."` and `types: ["node"]`, and the backend needed `strict: false` to preserve its compiler settings. Include linted test helpers in a suitable tsconfig so single-file hooks and full runs use the same project settings.
3. **Set a backend override if the backend still uses `strict: false`.** In the root `.oxlintrc.json`, make the override's `files` globs cover every path included by that non-strict tsconfig. The example below covers the paths in the openmotion and opengame backend tsconfigs from the trial. With non-strict null checking, conditionals produced false positives in the product snapshots. Leave `checksVoidReturn.attributes` at its default, `true`.

   ```json
   {
     "files": ["*.ts", "src/**", "shared/**", "gateway/**", "tracking/**"],
     "rules": {
       "typescript/no-misused-promises": ["error", { "checksConditionals": false }]
     }
   }
   ```

4. **Generate suppressions with the final tsconfigs and lint overrides.** If the repository already has `oxlint-suppressions.json`, run `pnpm exec oxlint --suppress-all` on an otherwise clean branch with the same type resolution and lint scope that CI uses, then verify with `pnpm exec oxlint`. Commit the suppressions with the opt-in `.oxlintrc.json` change. Even at the same harness version, `ratchet` recognizes the type-aware rules this change turns on and accepts their first entries in existing files. Existing rule totals can only shrink. A repository without a suppressions baseline fixes the findings in the opt-in change. [Ratchet rules](ratchet.md#why-a-config-or-version-change-admits-new-rule-ids)

See [ADR 0004](decisions/0004-type-aware-rules.md) for the trial results and decision.

### Lint scope

Run `pnpm exec od-harness lint-scope` or `npx --no-install od-harness lint-scope` with a harness version that provides the command. It checks the entire Git working tree and allows only the repository-root `.oxlintrc.json`, even when invoked from a package directory.

- Keep the Oxlint configuration in the root `.oxlintrc.json`. Remove other `.oxlintrc*` and `oxlint.config.*` files and move needed settings into the root file.
- Remove `.eslintignore` files. Ask the repository owner to review a scoped `overrides` or `ignorePatterns` entry in the root `.oxlintrc.json` for any justified exception. Document the reason in the repository's harness documentation.
- Keep tracked files out of Git ignore rules. The gate uses `git ls-files -ci --exclude-standard`, which includes `.gitignore`, `.git/info/exclude` and global Git excludes. Run `git check-ignore -v --no-index -- <path>` to find the rule. Narrow its pattern, or untrack an artifact that should only be generated locally or in CI. If Oxlint needs to skip a file that stays tracked, remove its Git ignore match and ask the repository owner to review an `ignorePatterns` entry in the root configuration. Document the reason.

The gate checks tracked lint configuration files and untracked ones that Git does not ignore. Ignored untracked files such as dependency installs and build artifacts are allowed.

Use `--format json` for scripts and `--format github` to print only the annotations and a short status. The default text output also attaches file annotations in GitHub Actions. [CLI diagnostics](diagnostics.md)

With a non-root `working-directory` in `gates.yml`, keep `.oxlintrc.json` at the repository root and keep the lint suppressions in the working directory. The built-in `ratchet` step looks for the lint configuration relative to the working directory and has no input for `--lint-config`. If `ratchet` needs to recognize rule changes in the root config, set `ratchet: false` and run it in `commands` with the path to the root config relative to the working directory. For example, with `working-directory: packages/web`, use `pnpm exec od-harness ratchet --base "$HARNESS_BASE_REF" --lint-config ../../.oxlintrc.json` (or use `npx --no-install` for npm). Have the repository owner review the workflow change.

## 3. Clean up what cannot be baselined

Unused disable directives are reported as errors but cannot go into `oxlint-suppressions.json` (opengame had 44, openmotion 43). After committing the configuration on the adoption branch, run `pnpm exec od-harness baseline refresh` in a clean working tree. Even before a baseline exists, it lists findings with file, line and column and exits 1 for unused directives. Remove just the unused rule name from a shared directive or delete an entirely unused comment. Rerun Oxlint before recording debt. Refresh never edits source or creates the initial baseline. Unused directives include disable comments for rules the presets turn off, such as `oxlint-disable-line react/refs` without the `react-compiler` preset (3 in each of the two).

The `base` preset's `od/no-swallowed-catch` reports empty catch blocks and rejection handlers, as well as handlers that only return a constant such as `null`, `undefined`, an empty string, or a boolean. A probe is exempt when `try` contains one direct call (optionally `await`ed) followed by `return true`, and `catch` contains only `return false`. The call must be free of assignments, increments, decrements, inline functions and chained calls. Non-empty string literals and non-empty template literals without interpolations are exempt in catch blocks and promise rejection handlers. If an upgrade reports more violations and the repository has `oxlint-suppressions.json`, run `oxlint --suppress-all` on an otherwise clean branch and commit the additional suppressions for existing files with the upgrade. Ratchet allows the increase only in that change. A repository without a baseline fixes the violations in the upgrade change. Run `oxlint --prune-suppressions` to remove any stale entries after fixes. See [the rule page](rules/no-swallowed-catch.md).

Also remove disable comments that name no rule (`/* eslint-disable */`, `// eslint-disable-next-line`, `/* oxlint-disable */`). They switch off every rule in their range, `od/*` included, and both `eslint-comments/no-restricted-disable` and `unicorn/no-abusive-eslint-disable` reject them, one report each. Do not baseline them: the baseline would then hold those two entries while the violations they hide never show up in it. To find them:

```sh
git grep -n -E '(eslint|oxlint)-disable(-next-line|-line)?[[:space:]]*(\*/|--|$)'
```

Upstream `@eslint-community/eslint-plugin-eslint-comments` crashes under Oxlint 1.96.0 on such a comment in the first line of a file, which drops every `od/*` result for that file. The base preset therefore loads od-harness's wrapper of the plugin (`dist/eslint-comments.mjs`), which reports these comments on their own line instead; see [docs/upstream/oxc-negative-column.md](https://github.com/nexu-io/od-harness/blob/main/docs/upstream/oxc-negative-column.md).

## 3a. Configure the incremental checks

`od-harness clones` (jscpd) and `od-harness unused` (knip) keep no baseline: they compare the change with its base commit and fail only on what the change adds. Both gates default to off. Enable each separately with `clones: true` or `unused: true` in the workflow (step 5). With `use-verify: true`, set `verify.clones` or `verify.unused` in `.harness/config.json` instead.

**Upgrade from 0.7.0-alpha.4 or earlier.** The harness no longer installs either tool. Install only the tools for the gates you enable, including gates run directly by scripts. Use these exact versions in the package where the harness runs.

```sh
# clones
pnpm add -D -E jscpd@5.4.3
# or npm install -D -E jscpd@5.4.3

# unused
pnpm add -D -E knip@6.50.0
# or npm install -D -E knip@6.50.0
```

Commit the devDependencies and lockfile together. The frozen install in `gates.yml` uses that lockfile. If a required tool is absent or incompatible, the command exits 2 and advisory mode reports **Unverified** and fails the job. If your own scripts need another knip version, follow [the alias instructions](unused.md#using-another-knip-version) before installing.

- **knip** runs with the repository's knip configuration at the root (`knip.json`, `package.json#knip`, …), on both sides. A repository that ran the maintainability report moves `.github/maintainability/knip.json` to `knip.json` at the root, in the adoption change, and removes the old report job. Without a configuration knip's defaults apply. Exemptions (`entry`, `ignore`, `ignoreDependencies`) live there, so the file belongs to the owner. Details: [unused](unused.md).
- **jscpd** runs with od-harness's settings (JavaScript and TypeScript, 12 lines and 80 tokens) and ignores only what `.harness/config.json` lists in `clones.ignore`: od-harness has no ignore list of its own, so without the file jscpd checks tests, fixtures, generated and vendored code too. A `.jscpd.json` is not read. Details: [clones](clones.md).

The two tools take their exclusions from different files, both owned by the platform owner (CODEOWNERS):

| Gate     | What it leaves out is listed in               | Not read by it         |
| -------- | --------------------------------------------- | ---------------------- |
| `clones` | `clones.ignore` in `.harness/config.json`     | the knip configuration |
| `unused` | the knip configuration (`entry`, `ignore`, …) | `.harness/config.json` |

Recommended `.harness/config.json`, to copy into the adoption change. It holds every glob of the maintainability report's `jscpd.json` (`.github`, `build`, `dist`, `fixtures`, `node_modules`, `template-library`, `templates`, `tests`, test and spec files, `*.d.ts`) and also leaves out coverage output, vendored code, minified files, `test/`, `__tests__/`, `__fixtures__/`, `__mocks__/` and generated code:

```json
{
  "clones": {
    "ignore": [
      "**/node_modules/**",
      "**/dist/**",
      "**/build/**",
      "**/coverage/**",
      "**/vendor/**",
      "**/*.d.ts",
      "**/*.min.js",
      "**/*.test.*",
      "**/*.spec.*",
      "**/__tests__/**",
      "**/test/**",
      "**/tests/**",
      "**/__fixtures__/**",
      "**/fixtures/**",
      "**/__mocks__/**",
      "**/generated/**",
      "**/__generated__/**",
      "**/*.generated.*",
      "**/.github/**",
      "**/template-library/**",
      "**/templates/**"
    ]
  }
}
```

A path listed there is not checked by `clones` at all: no clone in it fails, and no clone between it and other code. The owner decides what is added or removed, for example when a repository wants its tests checked too (remove the test globs) or has vendored code elsewhere (add its directory).

od-harness reads `.harness/config.json` from the directory it runs in, the `working-directory` of `gates.yml` (the repository root by default), as it reads lint suppressions, and the globs are relative to that directory. Where the gates run in a package of a larger repository, the file goes into that package: a `.harness/config.json` anywhere else is not read, and jscpd then checks every file, tests and fixtures included.

Trial on openmotion and opengame (adoption change against the snapshot HEAD, both clean): `clones` scanned 2,018 and 1,917 files with 84 and 106 existing clones in about 3 s; `unused` found 640 and 464 existing findings in about 5 to 6 s, with `npm ci` done first.

A repository whose JavaScript and TypeScript files are all smaller than jscpd's 80 tokens (a new repository) gives jscpd nothing to scan, and `clones` stops with exit 2 ("jscpd scanned no file") instead of passing. Leave `clones` off in the workflow inputs (the default in `v1`) and turn it on in the first change that adds such code (owner-reviewed).

## 4. Record existing lint debt

On the adoption branch, run `pnpm exec oxlint`. If there are existing findings to accept, run `pnpm exec oxlint --suppress-all`, rerun Oxlint and commit `oxlint-suppressions.json` with the dependency pin. Ratchet allows this file to be introduced only in the harness adoption change.

Run `pnpm exec od-harness size --merge-base origin/main` against the integration branch. Size reads over-budget files from that commit. List any owner-approved generated or vendored paths under `size.ignore` in `.harness/config.json`.

When upgrading an existing pin, compare the old and new size checks on the same change. Keep the legacy JSON if another branch or tool still needs it. Remove `size --init` and `size --update` from scripts. A move with lint suppressions still needs `baseline move`. [Size migration](size.md#upgrading-from-the-json-baseline)

### Adopting with zero debt

A clean repository such as od-platform can omit both baseline files. New files have the standard size budget. With ratchet enabled, a repository that adopted without lint suppressions fixes new lint violations in the change that introduces them, including on a harness upgrade.

## 5. Call the gate in CI

`.github/workflows/harness.yml`:

```yaml
name: harness

on:
  pull_request:
  push:
    branches: [main]
  merge_group:

permissions:
  contents: read

jobs:
  harness-gates:
    uses: nexu-io/od-harness/.github/workflows/gates.yml@v1
    with:
      clones: true # off by default in v1
      unused: true # off by default in v1
      commands: pnpm test # optional
```

Set `clones: true` and `unused: true` in the change that adopts or upgrades to a version of `@opendesignai/harness` that has these gates, together with the configuration of step 3a.

- The workflow picks pnpm (`pnpm-lock.yaml`) or `npm ci` (`package-lock.json`), sets up Node from `.node-version` and checks out the full history so `size` and `ratchet` can read the base commit.
- `Check harness source` validates exact registry pins and lockfile integrity before the frozen install. With pnpm, it checks project registry settings and rejects harness patches. After the install, `Check harness bin` verifies the real path of the CLI.
- Workflow revisions with lint-scope run `od-harness lint-scope` before `oxlint --deny-warnings --format github`. Both produce file annotations on GitHub pull requests. The workflow then runs `od-harness size` with the exported event commit and runs `ratchet`, `clones` and `unused` with `--base "$HARNESS_BASE_REF"`. It runs enabled gates through `pnpm exec` or `npx --no-install`, then runs each line of `commands`. Every command runs even after a failure. By default the job fails if any command failed.
- `HARNESS_BASE_REF` is the PR base, the merge-queue base, or the previous commit on push. On manual dispatch or a first push the legacy workflow exports the placeholder `HEAD`. For a separate dispatch-only workflow, an owner can set `size: false` and include `pnpm exec od-harness size --base <integration-ref>` in `commands`, with the intended fetched ref in place of the placeholder. Keep the ordinary size gate enabled for PRs.
- `use-verify` defaults to `false`. With a workflow ref that supports it and harness `0.3.0-alpha.0` or newer, set it to `true` to run `od-harness verify --ci --base "$HARNESS_BASE_REF"`, followed by `commands`. Verify runs lint-scope by default and ignores the individual gate inputs. The workflow warns when those inputs differ from their defaults. [Verify configuration](verify.md#repository-configuration)
- `lint`, `size` and `ratchet` default to `true`. `clones` and `unused` default to `false` in `v1`. In revisions with lint-scope, `lint-scope` defaults to `true` and can be disabled independently with `lint-scope: false` when `use-verify` is off. Turning a gate on or off goes through owner review.
- Other inputs are `commands` (default empty), `working-directory`, `node-version-file`, `fetch-depth`, `timeout-minutes` and `runs-on`. For a non-root working directory, see [Lint scope](#lint-scope) for the root configuration and `ratchet` setup. Keep `fetch-depth` at `0` so `size`, `verify`, `ratchet`, `clones` and `unused` can read the base commit. They exit with code 2 when it is missing.
- Use `commands` for checks that the enabled gates do not already run.
- Make the check `harness-gates / harness-gates` required in the branch ruleset.
- Reference the workflow by the git tag `v1` (`gates.yml@v1`), as above. To adopt lint-scope, upgrade to a package version and workflow ref that both include it. The workflow versioning policy keeps new default-on gates out of `v1`.

### Advisory adoption

For a CI-only trial, keep the dependency and configuration from the steps above. Skip hook installation and leave `harness-gates / harness-gates` **optional** in branch rules. In the workflow above, replace the job with the following. This example uses the same reviewed commit as `od-harness adopt` in 0.9.0-alpha.0. The existing `v1` tag does not include this input.

```yaml
jobs:
  harness-gates:
    uses: nexu-io/od-harness/.github/workflows/gates.yml@9706ac357451eeba0811d9f1cfc9c655b4a47aac
    with:
      advisory: true
      use-verify: true # omit for individual gates
```

Open a pull request with a known violation. Look for a warning on the affected line and **Findings** in the job summary. A completed run succeeds with **Clean** or **Findings**. An **Unverified** run fails the job so that incomplete checks stay visible in the PR list. Keeping the check optional allows merges during the trial.

- Exit 0 means clean, 1 means findings and 2 means unavailable. Other nonzero exits also count as **Unverified**. The workflow applies this convention to extra `commands` too. Use a wrapper if a tool has different exit codes.
- The individual Oxlint gate treats exit 1 as findings only for file diagnostics or Oxlint’s exact fileless stale suppression report. Otherwise, it reports exit 2 so a missing executable or broken lint configuration fails the job.
- A failed prerequisite, such as an install or a harness integrity check, stops setup. The error annotation and **Unverified** summary name the failed step.
- After setup, a failed command leaves later commands enabled. An unavailable result takes priority over findings and produces an error annotation. A cancelled or timed-out job may never reach the summary.

When the team is ready to enforce the checks, remove `advisory: true` or set it to `false`. Confirm a violation fails the job, fix it and make `harness-gates / harness-gates` required. Local agent hooks are independent of this switch.

## Day to day

| Situation                             | What to do                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lint reports a new violation          | Fix it. Do not add a disable comment (rejected) or touch the baseline (ratchet fails).                                                                                                                                                                                                                                                                                                                                                                              |
| You fixed existing debt               | Run `pnpm exec od-harness baseline refresh` after committing the fix, or `oxlint --prune-suppressions` before committing. Commit the smaller baseline. Verify advises on surplus counts alone. The standalone blocking Oxlint gate still fails.                                                                                                                                                                                                                     |
| A frozen file got smaller             | Commit the reduction. Once merged, it sets the next size ceiling.                                                                                                                                                                                                                                                                                                                                                                                                   |
| A frozen file must grow               | Move code out of it instead.                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| A file is deleted                     | Prune its lint suppressions with `oxlint --prune-suppressions`.                                                                                                                                                                                                                                                                                                                                                                                                     |
| A file or directory is moved          | Stage the rename with `git mv`. Size follows the detected rename automatically. If it has lint suppressions, run `od-harness baseline move <old path> <new path>` and commit the migrated entries. [Baseline move](baseline-move.md)                                                                                                                                                                                                                                |
| `od-harness clones` reports a clone   | Extract the shared code instead of copying it. Generated or vendored code goes into `clones.ignore` (owner review); the marker text `jscpd:ignore-start` or `jscpd:ignore-end` on added or edited lines (in a comment, a string or code) of the files jscpd scans—`.es`, `.es6` and files without those extensions whose first line is a shebang that contains `node` included—and tracked files among them that `.gitignore` or `.ignore` excludes, fail the gate. |
| `od-harness unused` reports a finding | Delete the unused file, export or dependency, or use it. Code used where knip cannot see it is declared in the knip configuration (owner review); the tags `@public`, `@beta` and `@alias` in a comment (a block comment, or a line comment on a line of its own), and tracked files that `.gitignore` excludes, fail the gate.                                                                                                                                     |
| An upgrade reports more violations    | If the repository already has `oxlint-suppressions.json`, run `oxlint --suppress-all` on an otherwise clean branch and commit the additional suppressions for existing files with the upgrade. Ratchet allows existing rule totals to grow only in that change. A repository without a baseline fixes the violations in the upgrade change.                                                                                                                         |
| Upgrading od-harness turns a rule off | Run `oxlint --prune-suppressions` and delete the disable comments that became unused, in the upgrade change.                                                                                                                                                                                                                                                                                                                                                        |
| Turning on React Compiler             | Extend `react-compiler` after `base` in the same change. Fix what it reports, or, in a repository that has `oxlint-suppressions.json`, baseline it there (`oxlint --suppress-all` on an otherwise clean branch); `ratchet` accepts the new rule IDs because this `.oxlintrc.json` change turns them on (it compares the effective configurations; an unrelated edit to `.oxlintrc.json` admits nothing).                                                            |
| Turning on type-aware linting         | Install the pinned backend and extend `type-aware` after `base`. Fix the findings or add the newly enabled rules to an existing baseline in the same change. [Type-aware linting](#type-aware-linting)                                                                                                                                                                                                                                                              |
