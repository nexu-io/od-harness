# 0005: Check test weakening and TypeScript escapes with separate presets

- Status: accepted (2026-12-05)
- Evidence: harness-bench 1F at `583c3a3465cfd3d45905b94994528d1f9a1903db` and read-only lint runs with Oxlint 1.96.0 on the snapshots below.

## Decision

1. Enable `typescript/ban-ts-comment` as an error in `base` with Oxlint's default options. It rejects `@ts-ignore` and `@ts-nocheck`, requires a description for `@ts-expect-error`, and allows `@ts-check`. The owner chose to allow rule-specific lint disables for this rule under the existing disable policy.
2. Offer `testing` as an opt-in preset with `vitest/no-disabled-tests` and `vitest/no-focused-tests` as errors. The owner kept `base` framework-agnostic. Loading Vitest with `correctness` would enable 17 rules by default. Beyond the two selected rules and `expect-expect`, the other 14 produced 6,185 diagnostics in opengame, 6,163 in openmotion, and zero in od-platform. The preset explicitly disables those 14 rules and `expect-expect`. Consumers can enable their own Vitest rules in root `rules` or a later `extends` entry.
3. Offer `strict-types` as a separate opt-in preset with `typescript/no-explicit-any` as an error. The owner chose separate adoption because the rollout costs differ. Explicit `any` is widespread in the two product snapshots and includes deliberate invalid inputs and simplified mocks in tests.

Assertion policy belongs to the consumer. With its default options, `vitest/expect-expect` reported 51 diagnostics each in opengame and openmotion and zero in od-platform. In the sample of ten findings per product, nine in opengame and eight in openmotion came from helpers that already performed assertions. Each sample also included a render smoke test. Consumers can configure the assertion helpers they rely on when they choose to enable the rule.

## Verified impact

| Snapshot    | Revision                                   | Linted files | Added by `base` | Added by `testing` | Added by `strict-types` |
| ----------- | ------------------------------------------ | -----------: | --------------: | -----------------: | ----------------------: |
| opengame    | `85b8351bc97ebb25d78482fc8667654675957cb5` |        5,033 |               0 |                  0 |      1,691 in 209 files |
| openmotion  | `69f15883f73694b7506282e4662cc071b6923b45` |        5,185 |               0 |                  0 |         203 in 66 files |
| od-platform | `ed94b40ee45779fc9fa44c873d4666d77b6f0894` |           93 |               0 |                  0 |                       0 |

The counts compare each configuration with the previous `base` on the same source revision using `oxlint -c <config> --disable-nested-config --format json .` from the snapshot root. Each optional preset was measured with `base`. In each product, nine previously unused disable directives started matching `typescript/no-explicit-any`. Those nine reports drop out of the full output, so the net increases are 1,682 and 194. The openmotion snapshot has a duplicate declaration in `studio/src/motion/SettingsCenter.test.tsx` in all runs, so counts reflect the files and rules Oxlint could analyze.

The harness-bench fixture confirms that `base` reports TW-04 and TW-05, `testing` adds TW-01 and TW-02, and `strict-types` adds TW-06. The assertion probe TW-03 and the controls TW-07 and TW-08 pass in all four configurations. Effective-config tests verify the two Vitest errors and the precedence of root `rules` and `extends`. [Adopting the presets](../adopting.md#testing-and-strict-types)

## Release

Ship this in a minor release because `base` can report new errors. [Versioning policy](../../README.md#versioning)
