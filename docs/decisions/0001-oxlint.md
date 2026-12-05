# 0001: Run od rules with Oxlint, write them in ESLint plugin format

- Status: accepted (2026-12-03)
- Scope: how `od/*` rules are written, which linter runs them, how existing debt is baselined, and single-file checks in agent hooks
- Evidence: the linter evaluation (ESLint, Oxlint and Biome on opengame `f1119f03c6` and openmotion `69f15883f`) and a survey of 65 well-known active repositories, both from 2026-12-03
- Supersedes: an earlier draft that chose ESLint

## Context

The 2026-12-03 review set the gate principle: every rule that a program can check becomes a linter rule and blocks in CI. Biome and Oxlint were both proposed; the original harness plan used ESLint 10 with typescript-eslint (no type-aware rules). The decision was to measure against four criteria first:

1. Can it host `od/*` custom rules, each with its own rule ID and a three-part message?
2. Can it block only new violations, with a per-file × per-rule baseline?
3. Can a single file be checked in under one second, including process start-up?
4. Can it run in Claude Code and Codex PostToolUse hooks and exit 2 on new violations?

Each linter implemented three representative rules: `od/no-locale-branch` (AST pattern), `od/no-shell-imports-product` (path-based import boundary that reads configuration) and `od/no-raw-storage`.

## Options

|                                            | ESLint 10.16.0                                       | Oxlint 1.96.0                                                                                                                                         | Biome 2.6.10                                                                                                                                                                                                       |
| ------------------------------------------ | ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Custom rules                               | Stable rule API; all three rules; rules read options | Loads the ESLint plugin unchanged through `jsPlugins`; hits identical to ESLint line by line. JS plugins are marked "alpha and not subject to semver" | GritQL cannot see the file path; path-based rules need the Developer Preview JS plugins; plugins cannot read options; same-file alias tracking took 9.9 s per file and had to be dropped (opengame: 20 fewer hits) |
| Block only new violations                  | Native bulk suppressions                             | Native `--suppress-all` / `--prune-suppressions`, same file format as ESLint; the flags are not in `--help` and the docs PR is unmerged               | None; needs a wrapper script                                                                                                                                                                                       |
| Single-file cold start (1,603 / 109 lines) | 304 / 224 ms                                         | 73 / 61 ms                                                                                                                                            | 89 / 37 ms (without alias tracking)                                                                                                                                                                                |
| Whole repository (opengame)                | 6.8 s                                                | 0.45 s                                                                                                                                                | 1.1 s                                                                                                                                                                                                              |
| Hook (fake Claude / Codex payloads)        | Works, 0.23–0.34 s                                   | Works, 0.08–0.09 s                                                                                                                                    | Works through a wrapper, 0.11–0.15 s                                                                                                                                                                               |
| Forbid inline disables of `od/*`           | Yes                                                  | Yes (eslint-comments plugin loaded as a JS plugin)                                                                                                    | No                                                                                                                                                                                                                 |

Survey (65 hand-picked active repositories, 2026-12-03): 20 use Oxlint as their main linter, 18 of them migrated from ESLint in 2026 (Vite, Vitest, Electron, Sentry, vercel/ai, tRPC, Turborepo, tldraw, PostHog, Twenty, Plane, Langfuse, LobeChat and others); at least 14 load custom JS plugin rules. Sentry's setup matches ours: design-system rules plus an `oxlint-suppressions.json` baseline. 30 still use ESLint, mostly framework repositories (React, Vue, Svelte) and the Codex and Gemini CLIs; 6 lint with Biome.

## Decision

1. **Oxlint runs the rules**, pinned to an exact version in od-harness (no `^`).
2. **Rules are written as an ESLint plugin**, loaded by Oxlint as a JS plugin, one rule ID per rule. Rules use only the ESLint API that Oxlint's JS plugins support: no type information, no `parserServices`, options that are plain JSON. The same plugin can be run by ESLint again at any time.
3. **Existing debt lives in `oxlint-suppressions.json`** and may only shrink; CI compares it with the base commit.
4. **No bypass**: `@eslint-community/eslint-plugin-eslint-comments` is loaded as a JS plugin to reject `eslint-disable` and `oxlint-disable` comments for `od/*` and `rules-of-hooks`; unused disable directives are reported.
5. **No Biome; ESLint is the fallback only.** CI never runs two linters.
6. Type-aware rules (for example floating promises) stay off. Oxlint's type-aware mode depends on TypeScript 7; revisit once the repositories are on TypeScript 7.
   [ADR 0004](0004-type-aware-rules.md) supersedes the deferral with an opt-in preset.

## Consequences

Benefits:

- About 0.07 s per file and 0.5 s per repository, so hooks and local verification cost almost nothing and there is room for the repositories to grow.
- Same toolchain family as Vite 8 (Rolldown, Oxc), in line with where the ecosystem is moving.
- Rule code is not tied to the runner; switching back to ESLint is a configuration change.

Costs and follow-ups:

- **Upgrade risk.** The JS plugin API is outside semver and the bulk suppression flags are undocumented. Before an Oxlint upgrade merges, Oxlint must match ESLint's RuleTester on every rule case (`test/oxlint-conformance.test.ts`). The two linters must also match on the file-and-line multiset of hits for every exported `od/*` rule on opengame and openmotion.
- **Noise when a baseline is exceeded**: once a file × rule count is exceeded, the whole group is reported (in the evaluation: one new hit, 68 lines). Hooks and local verification must filter by changed lines before showing results to an agent.
- **Unused disable directives** are not accepted into the ESLint baseline (opengame 39, openmotion 38); check the same for Oxlint and clean them up in the adoption change if needed.
- **Baselines are keyed by file path**: moving a file resurfaces its debt, so a `baseline move` command is needed before directories move.
- **`exhaustive-deps` is Oxlint's own implementation**, so counts change (opengame: ESLint 152, Oxlint 165); the differences were not reviewed one by one.

### Upgrade risk: full rule comparison

Run `pnpm build`, then `node scripts/hit-compare.ts <opengame-snapshot> <openmotion-snapshot>`. Oxlint loads the built plugin through the published `base`, `platform-boundary` and `product` presets. ESLint uses the source plugin and typescript-eslint and takes its rule settings, options and file overrides from the same configuration resolved by `oxlint --print-config`. The consumer configuration supplies the shell and product paths and the storage wrapper exemption. Each rule appears once in the report, with every preset that enables it.

Both linters use the trial's archived TypeScript file list, which excludes `*.test.*`, declaration files and the studio i18n directory. The base preset's CJK exemptions still apply to any selected spec files, test helpers and fixtures.

ESLint 10.16.0 and Oxlint 1.96.0 matched on all 12 rules in both snapshots:

- opengame `85b8351bc97ebb25d78482fc8667654675957cb5` (1,743 files)
- openmotion `69f15883f73694b7506282e4662cc071b6923b45` (1,857 files)

| Rule                          | Enabling presets               | opengame ESLint / Oxlint | openmotion ESLint / Oxlint |
| ----------------------------- | ------------------------------ | -----------------------: | -------------------------: |
| `od/no-api-path-literal`      | `base`                         |                329 / 329 |                  405 / 405 |
| `od/no-cjk-literal`           | `base`                         |              1538 / 1538 |                1720 / 1720 |
| `od/no-constant-flag`         | `base`                         |                    1 / 1 |                      2 / 2 |
| `od/no-error-message-match`   | `base`                         |                367 / 367 |                    20 / 20 |
| `od/no-locale-branch`         | `base`                         |                  51 / 51 |                    71 / 71 |
| `od/no-process-env`           | `base`                         |                141 / 141 |                    57 / 57 |
| `od/no-product-literal`       | `platform-boundary`, `product` |                    9 / 9 |                      0 / 0 |
| `od/no-raw-fetch`             | `base`                         |                  92 / 92 |                    51 / 51 |
| `od/no-raw-storage`           | `base`                         |                111 / 111 |                  119 / 119 |
| `od/no-shell-imports-product` | `platform-boundary`            |                  49 / 49 |                    15 / 15 |
| `od/no-swallowed-catch`       | `base`                         |              1179 / 1179 |                1062 / 1062 |
| `od/no-window-bus`            | `base`                         |                  66 / 66 |                    54 / 54 |

## Review triggers (any one of them reopens running the rules with ESLint)

- After an Oxlint upgrade, the rule cases or the hit comparison diverge and cannot be fixed within one release cycle.
- Oxlint removes or breaks the bulk suppression flags.
- A required rule can only be written with ESLint-specific APIs (for example `parserServices`).

Cost of switching back: the plugin code does not change; the configuration is rewritten as `eslint.config.mjs`; the baseline file format is the same and is regenerated once with ESLint rule IDs. This assumes ESLint can parse the repository's TypeScript: typescript-eslint 8.74 supports TypeScript below 6.1 only, so a repository already on TypeScript 7 that switches back must pin the parser to TypeScript 6, as this repository's `tools/ts-eslint-parser` does.

## Addendum: what the first version measured (od-harness 0.1.0-alpha.0, 2026-12-03)

- Configuration is `.oxlintrc.json` with `extends` (file paths, resolved relative to the extending file; package names are not resolved), not `oxlint.config.ts`.
- `options.reportUnusedDisableDirectives` takes effect from an extended configuration too (checked through two levels of `extends`, from a local file and from a preset in `node_modules`), although Oxlint's configuration schema describes it as root-only. The base preset sets it to `error`; `test/presets.test.ts` and `pnpm smoke` check that a consumer without the option still gets the errors, so an upgrade that changes this fails there.
- Unused disable directives are **not** accepted into `oxlint-suppressions.json` either (openmotion 40, opengame 41 at severity `error`). `oxlint --fix` removes some of them (same-line `oxlint-disable-line`); the rest are removed by hand in the adoption change.
- Exceeding a file × rule count reports the whole group under Oxlint too (one new hit in a file with 179 baselined hits: 180 reported).
- A disable comment that names no rule (`/* eslint-disable */`) makes `@eslint-community/eslint-plugin-eslint-comments` report at column -1. ESLint accepts that; Oxlint 1.96.0 throws a RangeError on line 1, and the file loses every JS plugin diagnostic (all `od/*`). The presets load a thin wrapper of the plugin (`src/eslint-comments/`) that reports at column 0 instead. A naive clamp that keeps the report's end inside the comment is suppressed by the comment itself, so the wrapper uses a zero-width location; `test/presets.test.ts` covers every directive form. Upstream issue draft: `docs/upstream/oxc-negative-column.md`.
- `oxlint --suppress-all` also freezes `eslint-comments/no-restricted-disable` reports. Inline disables that exist at adoption become baseline debt; `od-harness ratchet` keeps that count from growing.
- Oxlint reports columns in UTF-8 bytes (native rules too); ESLint reports UTF-16 code units. Lines agree. The conformance suite converts before comparing.
- With `correctness` enabled and the react plugin on, Oxlint also runs its React Compiler-derived correctness rules (`react/refs`, `react/set-state-in-effect`, `react/immutability`, …), which add several hundred baseline entries per repository. The base preset turns them off and the opt-in `react-compiler` preset turns them on ([0002](0002-react-compiler-rules.md)).
