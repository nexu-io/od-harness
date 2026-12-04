# Adopting od-harness in a repository

The goal of the adoption change: lint, size budget and baseline ratchet run in CI as the single required check `harness-gates`; all existing debt is frozen in baselines, and only new violations fail.

## 1. Install

Install from the public npm registry, `alpha` dist-tag, and pin both packages exactly. Oxlint must be the version od-harness is tested with (its `peerDependencies`).

```sh
pnpm add -D --save-exact @opendesignai/harness@alpha oxlint@1.96.0
# or: npm install -D --save-exact @opendesignai/harness@alpha oxlint@1.96.0
```

Releases are published to npm under the `opendesignai` organization with the `alpha` dist-tag. The first alpha releases are published by hand from the tarball that `pnpm pack` writes (never `npm publish` from the checkout, which would ship `catalog:` and `workspace:` specifiers); a CI release workflow with npm trusted publishing follows once the package exists. To try an unreleased change, install such a tarball directly, for example `"@opendesignai/harness": "file:vendor/opendesignai-harness-0.1.0-alpha.0.tgz"`.

Add a `.node-version` file if the repository does not have one; CI sets up Node from it.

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
- `od/no-product-literal` defaults to the full product names (`opengame`, `openmotion`), because the short ids `game` and `motion` are also ordinary words in product code. Platform repositories, where the short ids are product identities (manifest `name`, `/api/<name>/`), list them explicitly: `"od/no-product-literal": ["error", { "products": ["opengame", "openmotion", "game", "motion"] }]`.
- `react-compiler`: add `./node_modules/@opendesignai/harness/presets/react-compiler.json` as the last `extends` entry in a repository that uses React Compiler. od-platform extends it from the start; a product repository adds it in the change that turns React Compiler on, not before. It turns on the eight React Compiler-derived rules that `base` turns off (`react/refs`, `react/set-state-in-effect`, …), so it only works after `base`. Why: [ADR 0002](decisions/0002-react-compiler-rules.md).
- `extends` takes file paths, not package names, so keep the `./node_modules/…` prefix.
- The base preset reports unused disable directives as errors (`options.reportUnusedDisableDirectives`); there is no need to repeat it here.
- The base preset already turns `od/no-cjk-literal` off in tests and fixtures (`*.test.*`, `*.spec.*`, `__tests__/`, `__fixtures__/`, `fixtures/`). Exclude the repository's own i18n catalog, as `ignorePatterns` does above.
- Exemptions are `overrides` entries in this file. The file belongs to the platform owner (CODEOWNERS); every exemption is reviewed there, never inline.
- CODEOWNERS also gives the platform owner `package.json` (the harness version) and `.harness/config.json`. `od-harness ratchet` admits new rule IDs into an existing baseline only in a change to `.oxlintrc.json` or the harness version, so this review is what guards the baselines ([ratchet](ratchet.md#why-a-config-or-version-change-admits-new-rule-ids)). A new baseline file it admits only in the adoption change, without relying on review.
- Run Oxlint from the repository root: path options (`shell`, `product`) are relative to the working directory.

Add scripts:

```json
{
  "scripts": {
    "lint": "oxlint --deny-warnings",
    "size": "od-harness size",
    "ratchet": "od-harness ratchet --base origin/main"
  }
}
```

## 3. Clean up what cannot be baselined

Unused disable directives are reported as errors but cannot go into `oxlint-suppressions.json` (opengame had 44, openmotion 43). Run `oxlint --fix` (removes some) and delete the remaining reported comments by hand. This includes disable comments for rules the presets turn off, such as `oxlint-disable-line react/refs` without the `react-compiler` preset (3 in each of the two).

Also remove disable comments that name no rule (`/* eslint-disable */`, `// eslint-disable-next-line`, `/* oxlint-disable */`). They switch off every rule in their range, `od/*` included, and `eslint-comments/no-restricted-disable` rejects them. Do not baseline them: the baseline would then hold one `eslint-comments` entry while the violations they hide never show up in it. To find them:

```sh
git grep -n -E '(eslint|oxlint)-disable(-next-line|-line)?[[:space:]]*(\*/|--|$)'
```

Upstream `@eslint-community/eslint-plugin-eslint-comments` crashes under Oxlint 1.96.0 on such a comment in the first line of a file, which drops every `od/*` result for that file. The base preset therefore loads od-harness's wrapper of the plugin (`dist/eslint-comments.mjs`), which reports these comments on their own line instead; see [docs/upstream/oxc-negative-column.md](https://github.com/nexu-io/od-harness/blob/main/docs/upstream/oxc-negative-column.md).

## 4. Generate the baselines (only if there is existing debt)

If `pnpm exec oxlint` and `pnpm exec od-harness size` already pass, skip this step: see [Adopting with zero debt](#adopting-with-zero-debt).

On a clean checkout of the branch you are adopting on:

```sh
pnpm exec oxlint --suppress-all      # writes oxlint-suppressions.json
pnpm exec oxlint                     # must now pass
pnpm exec od-harness size --init     # writes .harness/size-baseline.json
```

Commit both files. `--suppress-all` and `size --init` are adoption-only commands; afterwards the baselines only shrink.

If some generated or vendored source is exempt from the size budget, list it in `.harness/config.json` before `--init`:

```json
{ "size": { "ignore": ["studio/src/generated/**"] } }
```

`od-harness ratchet` accepts a new baseline file only in the change that adds `@opendesignai/harness` to `package.json`, so generate the baselines in the adoption change itself. A baseline that the adoption change does not create cannot be added later.

### Adopting with zero debt

A repository whose code already passes (od-platform) adopts without baselines:

- do not run `oxlint --suppress-all` or `od-harness size --init`, and do not commit `oxlint-suppressions.json` or `.harness/size-baseline.json`;
- every violation fails CI from the first day and is fixed, never frozen;
- `od-harness ratchet` rejects any later change that creates either baseline file, also a harness upgrade or a change to `.oxlintrc.json`, and also when an administrator merges without owner review, as long as the caller's workflow keeps `ratchet` on (turning a gate off is a reviewed workflow change). This keeps the repository at zero: violations that an upgrade or a config change brings, including a newly extended `react-compiler` preset, are fixed in that change, not frozen.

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
      commands: pnpm test # optional
```

- The workflow picks pnpm (`pnpm-lock.yaml`) or `npm ci` (`package-lock.json`), sets up Node from `.node-version` and checks out the full history so `ratchet` can read the base commit.
- It always runs the gates, in this order: `oxlint --deny-warnings`, `od-harness size`, `od-harness ratchet --base "$HARNESS_BASE_REF"`, through `pnpm exec` or `npx --no-install`. Then it runs each line of `commands` (for example `pnpm test`, or `npm test` with npm). Every command runs even after a failure, and the job fails if any failed.
- `HARNESS_BASE_REF` is the PR base, the merge-queue base, or the previous commit on push.
- Inputs: `lint`, `size`, `ratchet` (booleans, default `true`; turning one off is a change to this workflow file and goes through owner review), `commands` (default empty), `working-directory`, `node-version-file`, `fetch-depth`, `timeout-minutes`, `runs-on`.
- Do not repeat `pnpm lint`, `od-harness size` or `od-harness ratchet` in `commands`: the gates already run them, from one definition in od-harness.
- Make the check `harness-gates / harness-gates` required in the branch ruleset.
- Reference the workflow by the git tag `v1` (`gates.yml@v1`), as above.

## Day to day

| Situation                             | What to do                                                                                                                                                                                                                                                                                                           |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lint reports a new violation          | Fix it. Do not add a disable comment (rejected) or touch the baseline (ratchet fails).                                                                                                                                                                                                                               |
| You fixed existing debt               | Run `oxlint --prune-suppressions` and commit the smaller `oxlint-suppressions.json`; CI fails until you do.                                                                                                                                                                                                          |
| A frozen file got smaller             | Run `od-harness size --update` and commit; CI fails until you do.                                                                                                                                                                                                                                                    |
| A frozen file must grow               | Move code out of it instead.                                                                                                                                                                                                                                                                                         |
| A file is deleted or moved            | Prune both baselines. A moved file does not keep its debt: `ratchet` rejects entries for paths the base does not have, so fix the violations at the new path until the owner-reviewed `od-harness baseline move` exists.                                                                                             |
| Upgrading od-harness adds a rule      | On an otherwise clean branch, run `oxlint --suppress-all` to baseline the new rule; `ratchet` accepts new rule IDs only when the harness version or `.oxlintrc.json` changed in the same change. A repository without `oxlint-suppressions.json` fixes the violations instead; `ratchet` does not let it create one. |
| Upgrading od-harness turns a rule off | Run `oxlint --prune-suppressions` and delete the disable comments that became unused, in the upgrade change.                                                                                                                                                                                                         |
| Turning on React Compiler             | Extend `react-compiler` after `base` in the same change. Fix what it reports, or, in a repository that has `oxlint-suppressions.json`, baseline it there (`oxlint --suppress-all` on an otherwise clean branch); `ratchet` accepts the new rule IDs because `.oxlintrc.json` changed.                                |
