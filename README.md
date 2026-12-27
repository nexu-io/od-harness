# od-harness

> [!WARNING]
> **Experimental.** This repository is an early pilot of the shared OpenDesign lint rules and CI
> gates. Rules, presets, commands and the workflow inputs will change without notice until the
> first stable release.

Machine-checked rules for OpenDesign repositories (od-platform, openmotion, opengame), kept in one place and synced to every repository:

- **`od/*` lint rules** written in ESLint plugin format and run by [Oxlint](https://oxc.rs/docs/guide/usage/linter) through `jsPlugins` ([decision record](docs/decisions/0001-oxlint.md));
- **presets** (`base`, `platform-boundary`, `product`, and the opt-in `test-http`, `node-runtime`, `react-compiler`, `testing`, `strict-types`, and `type-aware`) that a repository extends from its `.oxlintrc.json`;
- **`od-harness` CLI**: a lint scope check (`lint-scope`), a file size budget (`size`), a baseline ratchet (`ratchet`), incremental duplication and unused-code checks (`clones` with jscpd, `unused` with knip), and `baseline move` for files that move;
- **a reusable `harness-gates` workflow** (`.github/workflows/gates.yml`) that runs a repository's gate commands in CI.

Existing lint debt is recorded in `oxlint-suppressions.json` under the [ratchet policy](docs/ratchet.md). Size, clones and unused code compare the change with its base commit. An oversized file can retain its base line count, and a reduction takes effect when it lands. Error messages are written for coding agents: what was violated, the correct way, and the legitimate exemption, plus a link to the rule's page.

Status: alpha (0.9.1-alpha.1). Distributed through the public npm registry as `@opendesignai/harness` under the `alpha` dist-tag (npm organization `opendesignai`). 0.1.0-alpha.0 was published by hand; later versions are published by CI through npm trusted publishing (see [Versioning](#versioning)). How a repository adopts it: [docs/adopting.md](docs/adopting.md).

## Rules

| Rule                                                                    | Preset                     | Reports                                                                                                                                                                              |
| ----------------------------------------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [`od/no-product-literal`](docs/rules/no-product-literal.md)             | platform-boundary, product | branching on product identity (`=== "opengame"`, `currentProductId() === …`)                                                                                                         |
| [`od/no-product-token`](docs/rules/no-product-token.md)                 | platform-boundary          | configured product name tokens in literals, identifiers, template segments and JSX                                                                                                   |
| [`od/no-shell-imports-product`](docs/rules/no-shell-imports-product.md) | platform-boundary          | static imports from shell files into product directories (configured per repository)                                                                                                 |
| [`od/no-locale-branch`](docs/rules/no-locale-branch.md)                 | base                       | hard-coded copy in branches derived from the locale (`isZh ? "标题" : "Title"`)                                                                                                      |
| [`od/no-raw-storage`](docs/rules/no-raw-storage.md)                     | base                       | `localStorage` / `sessionStorage` outside the storage wrapper                                                                                                                        |
| [`od/no-swallowed-catch`](docs/rules/no-swallowed-catch.md)             | base                       | Empty or constant-only handlers. Exempts non-empty strings and probes with one call before `return true` and a `return false` catch. `// fail-open: <reason>` marks deliberate ones. |
| [`od/no-raw-fetch`](docs/rules/no-raw-fetch.md)                         | base                       | global `fetch()` outside the API client                                                                                                                                              |
| [`od/no-api-path-literal`](docs/rules/no-api-path-literal.md)           | base                       | hand-written `/api/…`, `/motion-api/…` paths outside the API client                                                                                                                  |
| [`od/no-window-bus`](docs/rules/no-window-bus.md)                       | base                       | `window.dispatchEvent`, `new CustomEvent`, listeners for custom event names on global objects                                                                                        |
| [`od/no-process-env`](docs/rules/no-process-env.md)                     | base                       | `process.env` outside the env registry                                                                                                                                               |
| [`od/no-error-message-match`](docs/rules/no-error-message-match.md)     | base                       | decisions made by matching error message text                                                                                                                                        |
| [`od/no-cjk-literal`](docs/rules/no-cjk-literal.md)                     | base                       | CJK text in source literals and JSX text                                                                                                                                             |
| [`od/no-constant-flag`](docs/rules/no-constant-flag.md)                 | base                       | module-level `const xxxEnabled = true` feature toggles                                                                                                                               |
| [`od/no-commented-out-code`](docs/rules/no-commented-out-code.md)       | base                       | commented-out JavaScript, TypeScript and JSX                                                                                                                                         |

Every rule is tested with ESLint's `RuleTester` and with the same cases run through the Oxlint CLI; both must report the same diagnostics. Together with `scripts/hit-compare.ts`, which compares ESLint and Oxlint hits on real code, that suite is the regression gate for Oxlint upgrades.

## Presets

| Preset                           | Contents                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `presets/base.json`              | the 11 base `od/*` rules (`od/no-cjk-literal` off for tests and fixtures); Oxlint's `correctness` category (eslint, typescript, unicorn, oxc, react plugins); `typescript/ban-ts-comment` (Oxlint defaults); `react/rules-of-hooks`; `react/exhaustive-deps`; `eslint-comments/no-restricted-disable` forbidding inline disables of `od/*`, `eslint-comments/*`, `rules-of-hooks` and `no-abusive-eslint-disable` (bare names cover any `<prefix>/` form), and disable comments that name no rule (through od-harness's wrapper of the eslint-comments plugin, see [adopting](docs/adopting.md#3-clean-up-what-cannot-be-baselined)); `unicorn/no-abusive-eslint-disable` also rejects disables without rule names; unused disable directives reported as errors; warnings fail the run (`denyWarnings`); `eslint/no-control-regex`, the eight compiler correctness rules in `react-compiler` and three noisy `suspicious` compiler rules (`react/exhaustive-effect-dependencies`, `react/hooks`, and `react/memo-dependencies`) turned off |
| `presets/platform-boundary.json` | `od/no-product-literal`, `od/no-product-token`, `od/no-shell-imports-product` (inactive until the repository sets `shell` and `product`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `presets/product.json`           | `od/no-product-literal`; product-package rules (published-imports-only, manifest checks) arrive with stage 2                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `presets/react-compiler.json`    | opt-in: nine React Compiler-derived rules (`react/refs`, `react/set-state-in-effect`, `react/immutability`, `react/preserve-manual-memoization`, `react/purity`, `react/use-memo`, `react/incompatible-library`, `react/static-components`, `react/unsupported-syntax`) as errors; extend it after `base` ([ADR 0002](docs/decisions/0002-react-compiler-rules.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `presets/test-http.json`         | Extend after `base` to allow raw fetch and API paths in `test/`, `tests/`, `__tests__/`, `*.test.*` and `*.spec.*` at any depth. Independent of the Vitest preset.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `presets/node-runtime.json`      | Extend after `base` to allow [parameter-based environment injection and child process forwarding](docs/rules/no-process-env.md#options) and [promisified boolean probes](docs/rules/no-swallowed-catch.md#options) under `desktop/src/`, `electron/` and `launchers/` at any depth.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `presets/testing.json`           | opt-in for Vitest: `vitest/no-focused-tests` and `vitest/no-disabled-tests` as errors. Extend after `base` and before presets that enable other Vitest rules. [Adoption guide](docs/adopting.md#testing-and-strict-types)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `presets/strict-types.json`      | opt-in: `typescript/no-explicit-any` as an error. Extend after `base`. [Adoption guide](docs/adopting.md#testing-and-strict-types)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `presets/type-aware.json`        | opt-in: `typescript/no-floating-promises`, `typescript/no-misused-promises`, and `typescript/await-thenable` as errors with `oxlint-tsgolint`; extend it after `base` ([adoption guide](docs/adopting.md#type-aware-linting))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

For Chinese-first products, [scope copy checks by path and data field](docs/rules/no-cjk-literal.md#chinese-first-products). Both copy rules remain enabled in `base`.

Presets are fragments: extend `base` plus the one that matches the repository. A repository that uses React Compiler also extends `react-compiler`, after `base` (od-platform from the start; a product repository in the change that turns React Compiler on). See [ADR 0002](docs/decisions/0002-react-compiler-rules.md).

To opt into type-aware linting, install the pinned `oxlint-tsgolint` backend and extend `type-aware` after `base`. [Adoption guide](docs/adopting.md#type-aware-linting)

Extend `testing` to catch skipped or focused Vitest tests and `strict-types` to catch explicit TypeScript `any`. [Adoption guide](docs/adopting.md#testing-and-strict-types)

With `categories.suspicious: "error"`, `base` keeps `react/exhaustive-effect-dependencies`, `react/hooks`, and `react/memo-dependencies` off. The category still enables `react/capitalized-calls`. See [optional `react/capitalized-calls`](docs/decisions/0002-react-compiler-rules.md#optional-reactcapitalized-calls) to enable it directly or configure exceptions.

> **`od/no-shell-imports-product` is silent until it is configured.** `platform-boundary` turns it on, but it only reports once the repository's `.oxlintrc.json` sets both `shell` and `product` (as below). Without them it checks nothing and says nothing, so set them in the adoption change and check that a known shell-to-product import is reported.

```json
{
  "extends": [
    "./node_modules/@opendesignai/harness/presets/base.json",
    "./node_modules/@opendesignai/harness/presets/platform-boundary.json"
  ],
  "rules": {
    "od/no-shell-imports-product": [
      "error",
      { "shell": ["studio/src/"], "product": ["studio/src/motion/game/"] }
    ]
  }
}
```

Oxlint resolves `extends` as file paths, so the `./node_modules/…` prefix is required. The base preset also turns on `reportUnusedDisableDirectives: "error"` and `denyWarnings: true`, so the root config does not need to.

### Typed configuration

`@opendesignai/harness/config` exports an `OxlintConfig` type for the root `.oxlintrc.json` and a `presets` object with preset paths. Use them in a TypeScript file to check `od/*` rule options and generate JSON. See the [typed configuration example](docs/adopting.md#typed-configuration).

## CLI

```text
od-harness config-check               detect root rule options lost in node-runtime overrides
od-harness lint-scope                 reject alternate lint configs and ignored tracked files
od-harness size [--base <ref> | --merge-base <ref> | --base-sha <sha>]   check file size budgets
od-harness ratchet (--base <ref> | --merge-base <ref> | --base-sha <sha>) check baseline changes
od-harness clones --base <ref>        no duplicated code that <ref> does not have (jscpd)
od-harness unused --base <ref>        no unused files, exports, dependencies that <ref> does not have (knip)
od-harness compare --base <ref> --base-report <file> --head-report <file> [--side-by-side <verify.json>]
od-harness comments --base <ref>      report excess added comment lines as a notice
od-harness openapi-compat --base <ref> check OpenAPI 3.x specs for N <-> N-1 compatibility
od-harness baseline refresh [--check] prune unused lint suppressions or check without writing
od-harness baseline move <from> <to>  move lint suppression entries along with moved files
od-harness init [--check]             generate or check repository agent configuration
od-harness doctor                     check the installed version and Codex hook trust; list guardrail states
od-harness doctor --upgrade           check tools, generated files and breaking defaults without writing
od-harness perf run|baseline|report   optional timing samples and performance hints
od-harness hooks report [--days N] [--format text|json]  summarize local hook decisions
od-harness verify [--quick | --ci (--base <ref> | --base-sha <sha>)] [--skip lint-scope] [--format text|json|github]
od-harness --version                  print the version
od-harness --help                     print the full command reference
```

See the [lint scope policy](docs/adopting.md#lint-scope) and the command guides for [size](docs/size.md), [ratchet](docs/ratchet.md), [compare](docs/compare.md), [clones](docs/clones.md), [unused](docs/unused.md), [openapi-compat](docs/openapi-compat.md), [baseline move](docs/baseline-move.md), [verify](docs/verify.md) and [doctor --upgrade](docs/upgrading.md).

For size and ratchet, `--merge-base <ref>` selects the local branch point. Local size checks default to `origin/main` unless configured otherwise. For an exact comparison on a manual run, use `--base-sha` with a full commit SHA. See [Choosing a base in CI](docs/verify.md#choosing-a-base-in-ci).

Size follows Git renames automatically. If the suppressions file is absent or has no entries for the old path, `baseline move` exits successfully with a one-line explanation.

Manage and check agent instructions with [the `agents` commands](docs/agents.md).

File-based checks support `--format text|json|github`. Consumer scripts can reuse the reporter from `@opendesignai/harness/report`. [CLI diagnostics](docs/diagnostics.md)

Generate and check repository hook configuration with [the agent setup commands](docs/agent-setup.md). An opt-in [OS sandbox](docs/sandbox.md) can make the protected files read-only for shell commands on Claude Code and Codex.

Run `od-harness verify` to check a change locally. It includes the lint scope gate by default and can run the agent reference check when configured. [Verify guide](docs/verify.md)

[od-harness comments](docs/comments.md) reports excess added comments as a notice.

See [Actions history and known issues](docs/history.md) for optional test and CI feedback.

See [Test masking hints](docs/masking.md) for advisory checks on skips, timeouts and retries.

See [Performance hints](docs/perf.md) to time existing commands, compare Vitest and GitHub Actions reports, or enable advisory verify and agent feedback.

### Advisory agent hooks

Set `hooks.mode` to `"advisory"` in `.harness/config.json` and run `od-harness init`.
Omitting the mode keeps `"enforce"`. See [agent decisions](docs/hooks.md#advisory-mode) for the three CLI protocols.

**Changed to notices**

- `git commit --no-verify` or `-n` skips hooks for one local commit without changing the hook configuration.
- Attribution in readable local commit messages and notes is a writing issue the author can correct before sharing.
- Stop reports failed or incomplete checks without another turn because CI still controls merging.

**Always keep the default decision**

- Protected files, gate settings, dependencies and harness regeneration can change which checks run.
- Git configuration and other hook bypasses can redirect checks or skip protections on operations beyond a local commit.
- Pushes, including force pushes and `git push --no-verify`, can change shared history.
- PR writes, merges, approvals and API mutations affect other repository users.
- Workflow runs, reruns, releases and Kubernetes writes can trigger deployments.
- Secrets, destructive commands and uninspectable inputs can cause harm before CI runs.

## CI

```yaml
jobs:
  harness-gates:
    uses: nexu-io/od-harness/.github/workflows/gates.yml@v1
    with:
      commands: pnpm test # optional: extra commands after the gates
```

The workflow picks pnpm or npm from the lockfile and sets up Node from `.node-version`. Before installing, `Check harness source` requires an exact registry version for `@opendesignai/harness` in dependency fields, overrides and resolutions, including npm workspace member pins. Exact `npm:` aliases and pnpm catalogs, including `catalog:default`, are supported. The checker matches harness names and protocol prefixes case-insensitively. Both lockfile formats require integrity. pnpm entries must omit `tarball`, `directory` and `repo`. The checker rejects harness patches and checks registry settings in `.npmrc` and `pnpm-workspace.yaml` through the repository root. npm entries must resolve under `https://registry.npmjs.org/@opendesignai/harness/-/`. Local, workspace, Git and direct HTTP(S) tarball sources fail the check.

After a frozen install, `Check harness bin` verifies that `node_modules/.bin/od-harness` resolves to the CLI declared inside the installed harness package.

Workflow revisions with lint scope run `od-harness lint-scope`, `oxlint --deny-warnings --format github`, `od-harness size` and `od-harness ratchet --base "$HARNESS_BASE_REF"` by default. Each gate can be disabled independently. Oxlint and the harness gates annotate offending files on GitHub pull requests.

The workflow sets `HARNESS_BASE_REF` to the PR base, merge queue base or previous push tip, falling back to `HEAD` when no base is available. Size reads this variable. Standalone `clones`, `unused` and `openapi-compat` use it by default when enabled.

With `resolve-comparison-base: true`, those three standalone gates use `HARNESS_COMPARISON_BASE` computed by the workflow revision. Extra `commands` can read `HARNESS_COMPARISON_BASE` too. Both `HARNESS_BASE_REF` and `HARNESS_EVENT_BASE_REF` retain the original event SHA. Resolution requires full history and a comparison distinct from `HEAD`, even with all three gates off. In a multi-event workflow, [enable resolution by event](docs/verify.md#choosing-a-base-in-ci) to avoid failing on first pushes and manual runs without a base.

`use-verify` defaults to `false`. With a workflow ref that supports it and harness `0.3.0-alpha.0` or newer, set `use-verify: true` to run `od-harness verify --ci --base "$HARNESS_BASE_REF"` using `.harness/config.json`. Verify runs lint scope by default. Verify, size and ratchet use the [previous tip on branch pushes and the merge base on PRs](docs/verify.md#choosing-a-base-in-ci). It ignores the individual workflow inputs `lint-scope`, `lint`, `size`, `ratchet`, `clones`, `unused` and `openapi-compat`. The workflow warns when their values differ from the defaults.

Both modes run through `pnpm exec` or `npx --no-install`, then run each line of `commands` and report all command failures. [Adoption guide](docs/adopting.md#5-call-the-gate-in-ci)

Workflow inputs on revisions that support [advisory adoption](docs/adopting.md#advisory-adoption)

| Input                                   | Default         | Effect                                                                                               |
| --------------------------------------- | --------------- | ---------------------------------------------------------------------------------------------------- |
| `advisory`                              | `false`         | Report findings as warnings in either mode. Setup failures and unverified checks still fail the job. |
| `strict-results`                        | `false`         | Check standalone harness CLI startup and JSON results. Incompatible pins exit 2.                     |
| `report-verdict`                        | `false`         | Publish the verdict in either mode. Redundant suppressions alone are maintenance notices.            |
| `resolve-comparison-base`               | `false`         | Resolve a distinct comparison for standalone clones, unused and OpenAPI checks.                      |
| `use-verify`                            | `false`         | Run the configured verify checks in place of the individual gates.                                   |
| `lint-scope`, `lint`, `size`, `ratchet` | `true`          | Enable each default gate independently.                                                              |
| `clones`, `unused`, `openapi-compat`    | `false`         | Enable additional gates independently.                                                               |
| `commands`                              | Empty           | Run extra Bash commands in order, one per line.                                                      |
| `known-issues`, `masking`, `timings`    | `false`         | Include the corresponding optional reports in the summary.                                           |
| `working-directory`                     | `.`             | Run in the directory containing the manifest and lockfile.                                           |
| `node-version-file`                     | `.node-version` | Read the Node version relative to the working directory.                                             |
| `fetch-depth`                           | `0`             | Fetch all history for base comparisons.                                                              |
| `timeout-minutes`                       | `15`            | Limit job duration.                                                                                  |
| `runs-on`                               | `ubuntu-latest` | Choose the runner label.                                                                             |

With `report-verdict: true`, the workflow publishes three outputs. An empty verdict means reporting did not complete.

| Output        | Meaning                                                                                        |
| ------------- | ---------------------------------------------------------------------------------------------- |
| `verdict`     | Aggregate result before advisory policy applies (`clean`, `findings` or `unverified`).         |
| `raw-exit`    | Corresponding status before advisory policy applies (`0`, `1` or `2`, respectively).           |
| `has-notices` | `true` if gates reported notices or baseline maintenance warnings, independent of the verdict. |

This repository's own workflows are linted by `.github/workflows/workflow-lint.yml` on pull requests that change `.github` (actionlint with shellcheck, and zizmor; known findings are listed in `.github/zizmor.yml`), and Dependabot (`.github/dependabot.yml`) proposes updates of the pinned action SHAs once a week; the actionlint image digest and the zizmor version are updated by hand. Hook tests on Windows (`windows-hooks.yml`) and the published consumer versions (`consumer-versions.yml`) also run only on pull requests that change their inputs, or by hand.

## Versioning

- New rules, and changes that make a rule or a preset report more (for example putting the React Compiler rules back into `base`), only ship in minor or major versions (`0.x`: the second number). Patch versions fix false positives, messages and tooling, and may turn rules off. When a patch reduces false positives or turns a rule off, existing suppressions can become stale and make `oxlint` fail ("There are suppressions that do not occur anymore"). Run `oxlint --prune-suppressions` in the upgrade change and delete any disable comments that become unused.
- The base-derived size check changes the public CLI and can report growth that a stale JSON allowance admitted. Ship it in a minor release. Existing `gates.yml@v1` callers adopt it through their exact package pin. [ADR 0006](docs/decisions/0006-base-derived-size.md)
- When an upgrade adds a rule or makes an existing rule report more, commit the suppressions for existing files with the upgrade (`oxlint --suppress-all` on an otherwise clean branch). A repository without `oxlint-suppressions.json` fixes the new violations because only the adoption change may create a baseline file. `od-harness ratchet` allows existing rule totals to grow only in an owner-reviewed `@opendesignai/harness` upgrade. A change to `.oxlintrc.json` alone can admit only new rule IDs that the owner-reviewed change turns on. See [the ratchet policy](docs/ratchet.md#why-a-config-or-version-change-admits-new-rule-ids).
- The public API includes the package's export `.` (`dist/plugin.mjs`: the `od` plugin as the default export, `VERSION`, and the types `Plugin`, `PluginRule`, `RuleContextLike` and `RuleMeta`), `./config` (`OxlintConfig` and `presets`), `./hook`, `./report`, `presets/*`, and the `od-harness` command. Other files in `dist/` are internal: the presets load `dist/eslint-comments.mjs` by path, and it exports the plugin and nothing else. Changes after 0.2.0-alpha.0: `dist/eslint-comments.mjs` no longer exports `clampLoc`, `parseRustDirective` and `wrapRule`, and the package no longer ships the declaration files `dist/cli.d.mts` (which was empty) and `dist/eslint-comments.d.mts`. The export `.` is unchanged. The build checks the packed package with publint and attw (`esm-only` profile) and fails on any warning.
- Oxlint and the optional peer `oxlint-tsgolint` are pinned exactly. Every PR that upgrades Oxlint must also upgrade `oxlint-tsgolint`. An Oxlint upgrade is its own release, after the conformance suite, `pnpm smoke` and `pnpm hit-compare` agree. [ADR 0001](docs/decisions/0001-oxlint.md)
- The eslint-comments plugin (`@eslint-community/eslint-plugin-eslint-comments`) and its two dependencies are bundled into `dist/eslint-comments.mjs`, so installing the harness does not install the plugin's peer dependency `eslint`. Their version is part of the harness release, and their licenses ship in `dist/THIRD-PARTY-LICENSES.md`.
- Releases go to the public npm registry under the dist-tag in `publishConfig.tag` (`alpha`). npm set `latest` to 0.1.0-alpha.0 on the first publish and alpha releases do not move it, so install with `@alpha` until the first stable release.
- Releases are published by `.github/workflows/release.yml` through npm trusted publishing: OIDC, no npm token stored anywhere, provenance added by npm. To release, a pull request sets the new `version` in `package.json`; once it is merged, a repository admin pushes the tag `v<version>` on that commit of `main` (the `v*` tag ruleset restricts creating and moving `v*` tags to admins). The workflow has two jobs. `verify` (read-only, outside the `npm` environment) checks that the tag matches the version, that a prerelease version has a `publishConfig.tag` other than `latest`, and that the commit is on `main`; runs `pnpm check` and `pnpm smoke`; packs the tarball `pnpm pack` writes (never the checkout, which would ship `catalog:` and `workspace:` specifiers) and logs the dist-tag the tarball will be published under (npm's own log says `latest` even when `publishConfig.tag` overrides it); and hands the tarball to `publish` as an artifact, with its SHA-256 as a job output. `publish` runs in the `npm` environment, which the trusted publisher on npm is bound to, with only `id-token: write`: it checks out and installs nothing, verifies the tarball against the SHA-256 from `verify`, and runs `npm publish <tarball> --access public --ignore-scripts`.
- In every release PR, review and normally update `ADVISORY_GATES_REF` in [src/cli/adopt.ts](src/cli/adopt.ts) to the full 40-character SHA of the reviewed `main` commit used for the release preparation. Review `.github/workflows/gates.yml`, `scripts/check-harness-source.ts`, `scripts/check-harness-bin.ts`, `src/cli/git.ts` and `src/cli/child-env.ts` at that commit. The workflow downloads the last two to resolve the comparison base. A patch release may retain the current pin when all five files are byte-identical between the two commits. Record the comparison in the PR. When changing the pin, update the commit and workflow blob IDs in `test/cli/adopt.test.ts`. Run `pnpm check` with full Git history so the adoption test can execute the pinned workflow's gate script, including the advisory stale suppression case.
- Callers reference `gates.yml` by the git tag `v1`, which never publishes. Move `v1` to a release commit only after that release has been published successfully, and only if it keeps `gates.yml` compatible for callers: a gate added in `v1` is off by default (as `clones` and `unused` are) and stays off until a caller turns it on, so moving the tag fails no caller. A gate on by default needs a new tag, `v2`. Moving `v1` also takes a repository admin.

### 0.9.1-alpha.0

This patch removes the generated Codex `git push` prompt. Codex rejects `prompt` under `approval_policy=never`, so ordinary pushes remain governed by the pre-bash hook without a second rules-file prompt. The `gh pr merge` prompt and all forbidden rules are unchanged. No new reports or CI gates are introduced, and the reusable workflow pin stays unchanged.

### Breaking in 0.9

0.9.0-alpha.0 turns on the two checks introduced in 0.8.0-alpha.3. [Pre-bash](docs/hooks.md) denies commands when expansion inside a resolved package script exceeds eight levels. [Launcher fallbacks](docs/rules/no-process-env.md#require-a-launcher-parameter) require a parameter of the nearest function when `allowLauncherEnv` is enabled. Run `od-harness doctor --upgrade` with the new CLI. See the [upgrade steps and measured impact](docs/upgrading.md#breaking-in-09) for both fixes and the deprecated `false` settings, which are planned for removal no earlier than 0.10.

**Reusable workflow.** In 0.9.0-alpha.0, `adopt` pins new [advisory callers](docs/adopting.md#advisory-adoption) to `nexu-io/od-harness/.github/workflows/gates.yml@bf27abe3a6918502506ac67cd7800fc422977ba4`. Review and update existing callers separately.

### 0.8.0-alpha.3

**Fixes for consumers ([#131](https://github.com/nexu-io/od-harness/pull/131)).** This fixes the alpha.2 regression that interrupted od-platform's release and `check:serial` jobs. On a release tag already on main or a manual checkout of its tip, `od-harness verify --ci --base origin/main` accepts an explicit integration ref whose merge base is `HEAD`. A clean checkout has no changes to report. Verify still runs the configured checks and project commands. To check the release commit itself, use `--base HEAD^`.

**Hook safety.** [Agent hooks](docs/hooks.md) check release tag reachability at every push URL, dynamic tag targets, tool inputs and remote pushes. They also handle failed responses and reconcile missing tool events at Stop. See [Consumer impact](#consumer-impact) for commands that can now be blocked.

- **Evidence (H16, [#126](https://github.com/nexu-io/od-harness/pull/126)).** If Stop cannot determine which paths require runtime evidence, it warns `NOT VERIFIED` and retries matching at the next Stop without spending a block. Run `od-harness verify --quick --evidence` to check manually.
- **Skipped checks (H17, H18, [#124](https://github.com/nexu-io/od-harness/pull/124)).** Hooks warn about unreadable or malformed pnpm catalogs, missing Stop session IDs and malformed Antigravity endings. Doctor explains how hooks can be inactive in Antigravity 1.5.31+ scratch sessions. Attach the project workspace, install locked dependencies and rerun doctor there. These notices do not block actions.

**Fewer false blocks.** Hooks allow static `git push -n` and `git push --dry-run` previews even with followed release tags. A later `--no-dry-run` restores push checks, and `--no-verify` remains blocked ([#132](https://github.com/nexu-io/od-harness/pull/132)). Stop recognizes a verified suppression reduction after a standalone refresh or prune without a tool call ID. It still checks subsequent writes. PostToolUse can compare shell snapshots saved before an upgrade, but a legacy match alone cannot authorize maintenance ([#134](https://github.com/nexu-io/od-harness/pull/134)).

**Opt-in in 0.8.0-alpha.3.** Both settings defaulted to `false` in this release.

- **Deep scripts (H06, [#121](https://github.com/nexu-io/od-harness/pull/121)).** Set `hooks.denyDeepPackageScripts` to `true` in `.harness/config.json` to block commands when the nesting limit cuts off analysis inside a resolved package script. This can also block harmless builds. Shorten the chain or invoke a nested script directly.
- **Launcher environment (R2, [#123](https://github.com/nexu-io/od-harness/pull/123)).** Set both `allowLauncherEnv` and [`requireLauncherEnvParameter`](docs/rules/no-process-env.md#require-a-launcher-parameter) on `od/no-process-env` to require that the receiver in `options.env ?? process.env` be a parameter of the nearest function.

**Diagnostics (O1, [#120](https://github.com/nexu-io/od-harness/pull/120)).** OpenAPI YAML findings point to the effective parameter or the nearest surviving parent. If no location survives, the diagnostic says `[file only]`. Compatibility decisions are unchanged.

**Test/CI only.** Windows hook fixtures gained timing probes ([#125](https://github.com/nexu-io/od-harness/pull/125), [#130](https://github.com/nexu-io/od-harness/pull/130)), bounded concurrency and isolated delivery deadlines ([#133](https://github.com/nexu-io/od-harness/pull/133)). Installed hook deadlines are unchanged.

#### Consumer impact

**CI ([#131](https://github.com/nexu-io/od-harness/pull/131)).** No new CI gate is enabled. [CI comparisons](docs/verify.md#choosing-a-base-in-ci) against literal `HEAD`, `@` or `HEAD~0` still exit 2, including with `--merge-base`. Use a real integration ref. Branch pushes still require the verified previous tip, and `--base-sha` requires a distinct full SHA. The reusable workflow and its adoption pin are unchanged.

**Installed hooks.** The following PreToolUse protections apply by default in both modes.

- **Followed tags (H02, [#128](https://github.com/nexu-io/od-harness/pull/128)).** A push can be blocked if any push URL lacks a protected annotated tag reachable from the new sources or retained remote history, even on deletion or a push of unrelated history. Failed Git reads or incomplete history can also block verification. For a branch-only push, use `--no-follow-tags`.
- **Dynamic writes (H04, [#129](https://github.com/nexu-io/od-harness/pull/129)).** Hooks deny explicit tag writes that could target a `v` release, including dynamic `git tag -d/-f`, push destinations and `gh release create`. They also deny pushes when the directory, remote or source prevents checking automatic tag following. Supply a literal non-release tag and explicit Git arguments. `--no-follow-tags` disables only automatic following.
- **Tool inputs (H10, [#122](https://github.com/nexu-io/od-harness/pull/122)).** Blank tool names, missing commands or paths, malformed write content and incomplete edit pairs can block a call. Supply the expected strings, including the full Codex patch in `tool_input.command`. Empty file contents and valid deletions still work.
- **Remote Codex pushes (H11, [#122](https://github.com/nexu-io/od-harness/pull/122)).** Hooks deny pushes that depend on unknown remote workspace state. Give an explicit destination and disable automatic following, for example `git push --no-follow-tags origin HEAD:refs/heads/topic`. Host branch policy still applies.
- **Lost responses (H12, [#124](https://github.com/nexu-io/od-harness/pull/124)).** Failure to write a nonempty PreToolUse response now exits 2 and can block Claude Code or Codex. Antigravity's supervisor can deny the call if its own output pipe works. Restore the output pipe before retrying. Empty allows are unaffected.

**Stop (H14, [#127](https://github.com/nexu-io/od-harness/pull/127)).** When PostToolUse is missing, incomplete or oversized, Stop reconciles pending shell and edit snapshots for the same session and worktree. Unexpected protected changes can block completion even without a Stop command. Recovered edits can trigger configured checks. Review the changed files and restore event delivery. Enforcement keeps the two-block limit. Advisory mode warns immediately.

**Generated files.** After upgrading, if checked-in files are out of sync, run `od-harness agents sync` for managed `AGENTS.md` markers and `CLAUDE.md` stubs. Run `od-harness init --check` to check generated files. For other stale outputs, follow the [upgrade guide](docs/upgrading.md), run `od-harness init` and review the diff before committing.

### 0.8.0-alpha.2

**Security fixes.** Upgrade promptly if you use [agent hooks](docs/hooks.md). PreToolUse now denies actions that could bypass protected paths through incomplete Git data, package scripts, GitHub CLI arguments, Codex patches or missing policy. Hooks also check `adopt` before it can write a baseline or configuration. See [Consumer impact](#consumer-impact-1) for the affected commands and recovery steps.

**CI correctness.** GitHub Actions branch pushes once again compare against the previous tip, including rewinds ([#108](https://github.com/nexu-io/od-harness/pull/108)). Opt into [strict verification](docs/verify.md#strict-ci-checks) with `verify --ci --strict-checks` to distinguish findings from incomplete checks. Use `--require-checks` to specify required check IDs ([#101](https://github.com/nexu-io/od-harness/pull/101)). Both `--result-file` and `verify --ci --advisory` enable strict checks and report one of [three verdicts](docs/verify.md#ci-verdicts-and-advisory-mode) — `clean`, `findings` or `unverified`. Advisory mode returns 0 for clean runs and confirmed findings. Unverified runs still exit 2 ([#104](https://github.com/nexu-io/od-harness/pull/104)).

**Reusable workflow.** In 0.8.0-alpha.2, `adopt` pinned new callers to `nexu-io/od-harness/.github/workflows/gates.yml@57d7153bd83089e8af67b622f34f5c24494f4c09`. Review and update existing callers separately. All three new inputs default to `false`. Set `strict-results` to check standalone harness startup and JSON results, and `report-verdict` for a three-state summary and outputs ([#105](https://github.com/nexu-io/od-harness/pull/105)). Set `resolve-comparison-base` to use the same comparison commit as verify for standalone clones, unused and OpenAPI checks ([#112](https://github.com/nexu-io/od-harness/pull/112)).

**Baseline.** Verify warns about unused suppressions by default. Opt into failure with `verify --ci --base <ref> --baseline-slack error`. [Baseline refresh](docs/ratchet.md#refresh-the-lint-baseline) prunes a temporary copy and replaces the original only after validating a reduction. Use `baseline refresh --check` for a read-only check ([#111](https://github.com/nexu-io/od-harness/pull/111)). Hooks recognize standalone refreshes that only reduce debt ([#102](https://github.com/nexu-io/od-harness/pull/102)).

**Upgrade.** Follow the [upgrade guide](docs/upgrading.md) and run `od-harness doctor --upgrade` to check tool pins and generated files without writing ([#113](https://github.com/nexu-io/od-harness/pull/113)). Run `od-harness config-check` to detect [node-runtime overrides that drop root options](docs/rules/no-swallowed-catch.md#combining-launcher-options) ([#103](https://github.com/nexu-io/od-harness/pull/103)). [Adopt](docs/adopting.md#start-with-advice) validates presets and baseline eligibility before setup ([#114](https://github.com/nexu-io/od-harness/pull/114)).

**New opt-in command.** [`od-harness compare`](docs/compare.md) checks for growth by file and rule using unsuppressed Oxlint reports from the PR comparison commit and HEAD. Use `--side-by-side verify.json` to preview the effect without enforcing growth. Existing verify and ratchet checks stay in place ([#117](https://github.com/nexu-io/od-harness/pull/117)).

#### Consumer impact

**CI and setup**

- **Pushes and invalid comparisons ([#108](https://github.com/nexu-io/od-harness/pull/108)).** A rewind that restores debt or removes an API can fail again with exit 1, restoring the 0.7.0-alpha.4 behavior. Check out the event head and fetch the `before` commit. A mismatched or unverifiable branch push, a CI comparison against HEAD itself, or an unreadable Git tree or blob in ratchet or OpenAPI now exits 2. There is no bypass. For a first push without a previous tip, run a [manual comparison](docs/verify.md#choosing-a-base-in-ci) with a distinct full `--base-sha` on size, ratchet or `verify --ci`.
- **Adoption ([#114](https://github.com/nexu-io/od-harness/pull/114)).** Scripts that run `adopt` can now exit 2 for missing presets, a missing or incompatible type-aware backend, or an unverifiable base when the baseline is absent. Install the selected tools and fetch the target branch or specify `--base`. Restore a deleted baseline. If the base already uses the harness without one, fix lint errors before retrying. There is no override. Existing callers with a different workflow pin require manual review.
- **Baseline refresh ([#111](https://github.com/nexu-io/od-harness/pull/111)).** Automated refreshes stop if the temporary copy cannot be pruned safely, counts grow or the worktree changes during a reduction. Retry in a clean, stable checkout with writable temporary storage. There is no override.

**Installed hooks**

These changes cover PreToolUse and Stop. PreToolUse protections apply in both hook modes with no per-rule opt-out. Stop retries depend on the hook mode.

- **Package scripts ([#100](https://github.com/nexu-io/od-harness/pull/100), H06).** Hooks inspect scripts in UTF-8 BOM manifests and deny commands on package or workspace manifest read errors. Restore read access. Script expansion limits are unchanged.
- **Git input ([#106](https://github.com/nexu-io/od-harness/pull/106), H13).** Malformed reused commits or truncated Git path lists block commit message reuse or staging. Check the Git objects and path output.
- **Worktrees and policy ([#107](https://github.com/nexu-io/od-harness/pull/107), H08, H09).** Claude Code denies calls in unresolved linked worktrees. All three agents deny calls when a tracked `.harness/config.json` is missing. Repair Git metadata or restore the file. Stop warns when it cannot verify the checkout.
- **Pushes ([#110](https://github.com/nexu-io/od-harness/pull/110), H01, H03).** Hooks deny pushes when required Git reads fail or return malformed data, and block matching branch batches including `:`, `+:` and effective `push.default=matching`. Repair Git access and specify a single feature branch.
- **GitHub writes ([#115](https://github.com/nexu-io/od-harness/pull/115), H07).** Hooks recognize attached dynamic options and sensitive GraphQL mutations after quoted `#` characters. They deny unresolved admin overrides and protected writes. Use explicit arguments for reads and follow the repository approval process for protected changes.
- **Codex patches ([#116](https://github.com/nexu-io/od-harness/pull/116), H05).** An incomplete or malformed native patch or a denied target anywhere in it blocks the whole call. Check all files and both ends of moves before retrying.
- **Adoption ([#109](https://github.com/nexu-io/od-harness/pull/109), [#118](https://github.com/nexu-io/od-harness/pull/118)).** Hooks deny opaque invocations and possible baseline creation. Run first adoption manually. With a confirmed regular baseline, Claude Code asks permission and Codex and Antigravity give notice. Package-name invocations also follow the rules for `init` and `agents sync`. For `npx` and `npm exec`, prefix flags alone do not redirect checks away from the caller’s checkout. Simple static PowerShell and cmd examples remain allowed.
- **Stop retries ([#102](https://github.com/nexu-io/od-harness/pull/102), H15).** If a successful check changes the worktree, enforcing hooks can block completion up to twice to recheck it, then warn that it remains unverified. Make checks read-only or set [`hooks.mode` to `"advisory"`](docs/hooks.md#advisory-mode) for an immediate warning without retries.

### 0.8.0-alpha.1

**Security fix (E06).** If you installed agent hooks with versions 0.3.0-alpha.0 through 0.8.0-alpha.0, upgrade to 0.8.0-alpha.1 as soon as possible. Only installations with agent hooks are affected. The reusable `gates.yml` workflow is unaffected and its pin stays unchanged for this patch.

When checking whether `git push` would include an unpublished release tag, the hook could ask for confirmation or show a notice instead of blocking the push if `git ls-remote` timed out or exited with code 128. In enforcement mode, the hook now blocks the push in both cases.

**Windows test stability.** [#98](https://github.com/nexu-io/od-harness/pull/98) also reduces intermittent hook test failures on Windows by limiting parallel workers, allowing more time for PowerShell startup, reusing a clean Git fixture and retrying temporary directory cleanup.

### Upgrading from 0.7.0-alpha.4 to 0.8.0-alpha.0

**Breaking change for `clones` and `unused`.** The harness no longer installs these tools. Add exactly `jscpd@5.4.3` for `clones` and `knip@6.50.0` for `unused` as devDependencies and commit the lockfile. Both gates default to off. The optional peer ranges are `*` so disabled gates can coexist with other versions. An enabled gate exits 2 if its tool is missing or has a different version. See [installation](docs/adopting.md#3a-configure-the-incremental-checks) and [keeping another knip version](docs/unused.md#using-another-knip-version).

**Workflow compatibility.** This release leaves `v1` unchanged. For a compatible workflow pin, see [0.8.0-alpha.2](#080-alpha2).

- Set [`advisory: true`](docs/adopting.md#advisory-adoption) in the workflow to report findings as warnings. Setup failures and unverified checks still fail the job.
- [`od-harness adopt`](docs/adopting.md#start-with-advice) creates the lint and harness configs, a baseline and a pinned advisory workflow without installing agent hooks. For agent feedback, set [`hooks.mode`](docs/hooks.md#advisory-mode) to `"advisory"` and run `od-harness init`.
- [`verify`](docs/verify.md) compares changes against the merge base of `HEAD` and the selected ref. Surplus lint suppressions produce a warning by default. Use `verify --ci --base <ref> --baseline-slack error` to block them. Run [`od-harness baseline refresh`](docs/ratchet.md#refresh-the-lint-baseline) in a clean worktree to prune them.
- Enable [`openapi-compat`](docs/openapi-compat.md) to check OpenAPI 3.x compatibility across versions.
- Extend `base` with `test-http` to allow raw fetch and API paths in tests, or `node-runtime` to enable `allowLauncherEnv` and `allowPromisifiedProbes` in launcher code. Use [`ignoreFields`](docs/rules/no-cjk-literal.md#options) on `od/no-cjk-literal` and `od/no-locale-branch` to exempt specific data fields.

## Next steps

- **`budget-exception`**: an owner-approved way through the gates for a single change (for example a PR label that `gates.yml` reads). Not built yet; today the only exemptions are owner-reviewed configuration (`overrides` in the lint config, `.harness/config.json`, the knip configuration).
- **A narrower condition for new rule IDs in upgrades**: a change to `.oxlintrc.json` admits only the rules it turns on (`ratchet` compares the effective configurations), but an upgrade of `@opendesignai/harness` still admits every new rule ID, because CI only has the new presets ([why](docs/ratchet.md#why-a-config-or-version-change-admits-new-rule-ids)). One way: ship the rule list of every harness version in the package, so `ratchet` knows which rules an upgrade turned on.
- **More baseline kinds**: stylelint counts per file, when they exist, join `ratchet` and `baseline move` as another file-based baseline.

## Development

Node 25 and later no longer ship corepack, so install pnpm with npm, at the version `packageManager` in `package.json` pins (12.26.0). A global install puts `pnpm` on the `PATH` for every command, including the scripts that call `pnpm` again (`pnpm check`, `pnpm smoke`); `npx pnpm@12.26.0` would have to prefix each command instead. Where corepack is still available (Node 24 and earlier), `corepack pnpm …` works as well.

```sh
npm install --global pnpm@12.26.0   # once; the version of packageManager in package.json
pnpm install
pnpm check                          # format, lint, size, build, typecheck, test, knip — what CI runs
pnpm smoke                          # pack, install into fresh npm and pnpm projects, lint with the presets (network)
pnpm trial <snapshot-dir>...        # run the presets on git checkouts of product repositories (read-only; writes .trial/)
pnpm hit-compare <snapshot-dir>...  # ESLint vs Oxlint hits on real code (after pnpm build); required before an Oxlint upgrade
pnpm overhead [--repo <dir>]        # bytes, estimated tokens and wall time each hook adds per call (after pnpm build)
```

| Path                      | Contents                                                                                                                                                                                                  |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/plugin/`             | the `od` plugin: one file per rule in `rules/`, shared helpers in `utils/`                                                                                                                                |
| `src/eslint-comments/`    | the eslint-comments plugin as the presets load it (bundled into dist): upstream rules with the Oxlint fixes of `wrapper.ts`                                                                               |
| `src/config.ts`           | the `./config` export: the `OxlintConfig` type and preset paths                                                                                                                                           |
| `src/cli/`                | the `od-harness` command: `lint-scope`, `size`, `ratchet`, `clones`, `unused`, `comments`, `baseline move`, `agents`, `verify`, `init`, `doctor` and `hooks report`; `report.ts` is the `./report` export |
| `src/hook/`               | the agent hooks: shell parsing (`shell/`), policy rules (`rules/`), protected paths, agent adapters (`adapters/`) and the runtime behind the `./hook` export (`runtime/`)                                 |
| `presets/`                | consumer presets; `presets/rules/` holds the rule sets without the plugin binding                                                                                                                         |
| `test/`                   | RuleTester cases (`test/rules/*.cases.ts`), Oxlint conformance, CLI, presets, workflow tests                                                                                                              |
| `docs/`                   | rule pages, adoption guide, decision records; upstream issue drafts (`docs/upstream/`, not packed)                                                                                                        |
| `tools/ts-eslint-parser/` | tests and `scripts/hit-compare.ts` only: typescript-eslint's parser pinned to TypeScript 6                                                                                                                |
| `scripts/`                | `smoke-pack.ts`, `trial.ts`, `hit-compare.ts`, `overhead.ts`, `check-harness-source.ts` and `check-harness-bin.ts`                                                                                        |
| `skills/`                 | agent skills that `od-harness init` installs into a repository (`od-feature-intake`, `od-pre-pr-review`)                                                                                                  |

This repository lints itself with the base rule set (`.oxlintrc.json` loads both plugins from `src/`) and, as od-platform does, the `import` and `vitest` plugins, the `suspicious` category, `typescript/no-explicit-any` and `import/no-cycle`. `vitest/valid-expect` allows Vitest's message argument (`expect(value, message)`), `vitest/expect-expect` counts helpers named `expect*` and `assert*` as assertions, and `vitest/valid-title` accepts test names taken from fixtures. `unicorn/no-array-sort` requires `toSorted()`. `vitest/no-conditional-expect` stays off because the table-driven tests only check a message in the cases that expect one. Splitting those tables would duplicate them.

## License

[Apache-2.0](LICENSE)
