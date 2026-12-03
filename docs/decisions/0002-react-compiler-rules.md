# 0002: Keep the React Compiler rules out of the base preset

- Status: accepted (2026-12-03)
- Scope: which of Oxlint's `react/*` correctness rules the `base` preset runs
- Evidence: trial runs of the presets on opengame `f1119f03c6` and openmotion `69f15883f7` (Oxlint 1.96.0, `pnpm trial`), 2026-12-03

## Context

The `base` preset turns on Oxlint's whole `correctness` category with the `react` plugin. In Oxlint 1.96.0 that category includes eight rules derived from React Compiler's checks:

`react/refs`, `react/set-state-in-effect`, `react/immutability`, `react/preserve-manual-memoization`, `react/purity`, `react/use-memo`, `react/incompatible-library`, `react/static-components`.

They check the assumptions React Compiler relies on. Neither product repository uses React Compiler, and none of the eight is in the harness plan's rule table. In the trial they made up a large share of what the presets reported:

| Repository | Diagnostics | From the eight rules | Largest                               |
| ---------- | ----------- | -------------------- | ------------------------------------- |
| openmotion | 4,299       | 681 (15.8%)          | `refs` 395, `set-state-in-effect` 213 |
| opengame   | 7,489       | 890 (11.9%)          | `refs` 464, `set-state-in-effect` 316 |

The diagnostics are the baseline entries (openmotion 4,259, opengame 7,448) plus the unused disable directives that cannot be baselined (40, 41).

## Decision

1. `base` turns the eight rules off explicitly. `react/rules-of-hooks` and `react/exhaustive-deps` stay on.
2. A separate preset, `presets/react-compiler.json`, turns the eight rules on as errors. It is extended after `base` (a later `extends` entry wins, so listed before `base` it has no effect).
3. od-platform extends `react-compiler` from the start. A product repository extends it in the change that turns React Compiler on.

## Consequences

- Trial after the change: openmotion baseline 3,578 entries in 500 files (was 4,259 in 629), opengame 6,558 in 547 files (was 7,448 in 682). With `react-compiler` extended again, both repositories report exactly the earlier 681 and 890.
- Disable comments for these rules become unused directives under `base` alone, and unused directives are errors. Both snapshots have three `oxlint-disable-line react/refs` comments (unused directives: openmotion 43, opengame 44). The adoption change deletes them, or the repository extends `react-compiler`.
- Turning `react-compiler` on later changes `.oxlintrc.json`, so `od-harness ratchet` accepts the new rule IDs in that change. A repository that has `oxlint-suppressions.json` can freeze the existing hits there (`oxlint --suppress-all` on an otherwise clean branch); a repository without it fixes them, because only the adoption change may create a baseline file.
- This decision covers the eight rules above only. Oxlint 1.96.0's `correctness` category has further React rules in the same area (`react/set-state-in-render`, `react/globals`, `react/error-boundaries`, `react/void-use-memo`); they stay in `base` and report nothing on either snapshot.
- Versioning (README, "Versioning"): a change that makes a preset report more, such as putting these rules back into `base`, only ships in a minor or major version; a change that only turns rules off, like this one, may ship in a patch version.
