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

## Follow-up (2026-12-04)

Oxlint 1.79.0 split `react/react-compiler` into individual rules and aligned their categories with the upstream presets. Oxlint 1.96.0 still has 22 of these rules. Twelve are in `correctness` and ten are in other categories, including the compiler's `invariant`, `syntax`, and `todo` diagnostics. [Oxlint 1.79.0 release notes](https://github.com/oxc-project/oxc/releases/tag/oxlint_v1.79.0)

The follow-up trial ran the ten rules on openmotion `69f15883f7`, opengame `f1119f03c6`, and od-platform `ed94b40`. The product counts use the same file scope as the original trial.

| Rule                                   | Oxlint category | Upstream preset | openmotion | opengame | od-platform | Decision                                                                                   |
| -------------------------------------- | --------------- | --------------- | ---------: | -------: | ----------: | ------------------------------------------------------------------------------------------ |
| `react/unsupported-syntax`             | restriction     | recommended     |          0 |        0 |           0 | Enable in `react-compiler`.                                                                |
| `react/capitalized-calls`              | suspicious      | off             |          0 |        0 |           0 | Leave optional for consumers.                                                              |
| `react/no-deriving-state-in-effects`   | perf            | off             |          1 |        2 |           0 | Omit. `set-state-in-effect` reported the same three lines.                                 |
| `react/exhaustive-effect-dependencies` | suspicious      | off             |        279 |      340 |           0 | Set to `off` in `base`. All ten sampled reports were false positives.                      |
| `react/hooks`                          | suspicious      | off             |         18 |       18 |           0 | Set to `off` in `base`. In each repo, `rules-of-hooks` covered all three real findings.    |
| `react/memo-dependencies`              | suspicious      | off             |         59 |       59 |           0 | Set to `off` in `base`. All ten sampled reports were false positives.                      |
| `react/rule-suppression`               | restriction     | off             |          0 |        0 |           0 | Omit. Oxlint always enables hooks and memo validation, so the compiler skips suppressions. |
| `react/invariant`                      | restriction     | off             |          4 |        1 |           0 | Omit. Reports internal compiler failures.                                                  |
| `react/syntax`                         | restriction     | off             |          0 |        0 |           0 | Omit. Reports compiler syntax diagnostics.                                                 |
| `react/todo`                           | restriction     | off             |        271 |      335 |           0 | Omit. Reports compiler features that have yet to be implemented.                           |

`react/unsupported-syntax` is the only upstream `recommended` rule in this group. It catches constructs such as `eval` in a component that prevent the compiler from analyzing it. Adding it as an error to `react-compiler` requires zero fixes in od-platform. On the product snapshots, the compiler rules would still add 681 baseline entries in openmotion and 890 in opengame when those repositories adopt the preset. [React rule documentation](https://react.dev/reference/eslint-plugin-react-hooks/lints/unsupported-syntax)

od-platform enables `categories.suspicious: "error"`, which otherwise activates four rules in this group. An explicit rule setting in an extended preset takes precedence over a consumer's category setting. `base` sets `exhaustive-effect-dependencies`, `hooks`, and `memo-dependencies` to `off`. The effect rule often reports dependencies intentionally used to rerun effects. The hooks rule reported 15 false positives in each product repository, including 13 Zustand `getState()` calls. `capitalized-calls` still runs with `suspicious`.

### Optional `react/capitalized-calls`

Calling a component as `Child()` during render bypasses React's component handling. This rule flags the call so it can be rendered as `<Child />`. The trial found zero reports across the three repositories and confirmed the rule on a fixture. Upstream defaults it to `off`. To opt in, add the following rule to the consumer's `.oxlintrc.json` alongside its existing rules.

```json
{
  "rules": {
    "react/capitalized-calls": "error"
  }
}
```

The `allow` and `allowPattern` options match only the function names in direct calls. Use `allow` for exact names and `allowPattern` for a naming convention. For example, replace `"error"` with `["error", { "allow": ["CreateSchema"], "allowPattern": "Event$" }]`. [Oxlint rule options](https://github.com/oxc-project/oxc/blob/oxlint_v1.96.0/crates/oxc_linter/src/rules/react/capitalized_calls.rs)

In Oxlint 1.96.0, namespace member calls such as `Ns.CreateSchema()` still trigger the rule with these options. Set `react/capitalized-calls` to `"off"` for the affected files in `overrides`, or keep the rule off across the repository.
