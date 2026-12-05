# 0004: Offer an opt-in type-aware preset

- Status: accepted (2026-12-05)
- Evidence: the 2026-12-04 trial for od-harness #4, using Oxlint 1.96.0, openmotion `69f15883f7`, opengame `f1119f03c6` and od-platform `ed94b40ee4`

## Decision

Repositories can extend `presets/type-aware.json` after `base`. It sets `options.typeAware: true` and enables three rules as errors.

- `typescript/no-floating-promises`
- `typescript/no-misused-promises`
- `typescript/await-thenable`

This supersedes the deferral in item 6 of [ADR 0001](0001-oxlint.md#decision). Opting in requires a backend dependency and explicit TypeScript project settings, so the base preset keeps type-aware linting off.

Use `oxlint-tsgolint` 7.0.2009, the stable backend based on TypeScript 7.0.2. The trial also ran `tsrs` 7.1.0-beta.tsrs9, which is based on the TypeScript 7.1 beta. Its diagnostics matched at every location and its warm full-repository runs were 22–36% faster. The choice prioritizes the stable backend. The harness declares an exact optional peer and installs it for its integration test. Each Oxlint upgrade PR also upgrades the tsgolint pin because Oxlint's minimum backend version can change.

Type-aware mode activates rules from enabled categories. With only the three errors declared, the base configuration produced findings from nine more rules, adding 412 diagnostics in openmotion and 428 in opengame. od-platform gained 54–60 extra findings depending on whether dependencies were built. It adopts without a baseline. The preset explicitly disables all 59 other type-aware rules, and the test compares the preset with the pinned Oxlint's `--rules --format json` output.

Setting `typeAware` in the preset makes plain lint, file hooks and `--suppress-all` use the same rules. The trial found that a later run without the CLI flag rejected type-aware suppressions as stale when only `--type-aware` enabled the rules. Oxlint reports a related failure for inline disable directives. [Upstream issue #26281](https://github.com/oxc-project/oxc/issues/26281)

## Findings

The first two count columns below use TypeScript 7's implicit `strict: true` for the backend. The last two preserve the products' backend `strict: false` and disable `checksConditionals` there.

| Rule                   | openmotion implicit | opengame implicit | openmotion recommended | opengame recommended |
| ---------------------- | ------------------: | ----------------: | ---------------------: | -------------------: |
| `no-floating-promises` |                  64 |                60 |                     64 |                   60 |
| `no-misused-promises`  |                 116 |               127 |                    113 |                  127 |
| `await-thenable`       |                   4 |                 9 |                      3 |                    9 |
| Total                  |                 184 |               196 |                    180 |                  196 |

Of 53 sampled diagnostics from the implicit configuration, seven identified bugs at two code sites. One ignored a fullscreen request that could reject. The other typed a callback as returning `void` even though it returned a promise, producing six findings across both products. One diagnostic out of 53 was a false positive, five were inconclusive and 40 were valid findings with no observed runtime impact.

Single-file lint on the median openmotion file went from 0.10 s to 0.35 s, within the 1 s limit from ADR 0001. The observed single-file runs with type-aware lint took 0.31–0.36 s. The trial estimated an extra 5–10 s per `gates.yml` run for installation and lint on a GitHub-hosted runner. It measured local timings and estimated the runner cost from those timings.

## Adoption prerequisites

- Resolve workspace types before lint. Prefer `paths` to the source or an `exports` condition named `source` with `customConditions`. A caller can also arrange for build to run first. The od-platform trial showed that lint could silently miss unhandled promises across packages when declarations in `dist` were absent.
- Give linted files a tsconfig that specifies their intended TypeScript 7 settings, including `rootDir`, `types` and `strict`. Files that use an inferred project can produce different diagnostics in single-file hooks and full runs.
- Use a consumer override for `no-misused-promises` with `checksConditionals: false` in backends that still set `strict: false`. Keep `checksVoidReturn.attributes` enabled by default. Generate any allowed baseline with `--suppress-all` once the tsconfigs, overrides and type resolution match CI.

Installation, a sample override and the build-first workflow configuration are in the [adoption guide](../adopting.md#type-aware-linting).
