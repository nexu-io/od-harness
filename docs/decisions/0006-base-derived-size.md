# 0006: Derive file size allowances from the base commit

Status: Accepted on 2026-12-06 by the platform owner.

At `1a8f626`, standalone `size` takes its ceiling from the working copy of `.harness/size-baseline.json`. A change from 900 to 901 lines passes if the same change raises that entry to 901. A separate successful ratchet comparison is needed to catch the edit. Size should decide whether source grew from evidence outside the proposed change. Trunk compares changes with their upstream branch, and the harness already compares clones and unused code with a base commit. [Trunk Hold the Line](https://docs.trunk.io/check/configuration/hold-the-line) · [Clones](../clones.md)

**Amendment (2026-12-15).** The direct CI comparison described in sections 1 and 3 is superseded. PR checks use the merge base with the integration ref, so target-only changes after divergence cannot change a topic’s allowance. A GitHub test merge already includes the target, so its first parent supplies the current allowances. [Choosing a base in CI](../verify.md#choosing-a-base-in-ci)

GitHub Actions branch pushes compare with the verified previous tip so a force push cannot silently restore debt. Manual `--base-sha` comparisons also use the requested commit directly. These direct comparisons require a distinct readable commit and work without shared history.

## 1. Budget and comparison point

Keep the existing extensions, line counting, regular-file filter, 800-line source limit and 1,500-line test/CSS limit. Apply the working directory's reviewed `size.ignore` to both names. Compare the working tree (including unignored untracked files) with regular-file blobs in the base tree.

| File at the comparison commit                               | Ceiling in the proposed change         |
| ----------------------------------------------------------- | -------------------------------------- |
| Counted and already over its own budget                     | Its actual base line count             |
| Absent, outside the counted paths, or within its own budget | The destination path's ordinary budget |

A 900-line file can become 850 immediately. Once the reduction reaches the comparison branch, 851 fails. Using adoption-time counts would preserve unused headroom. Reading the JSON from Git would protect it against edits in the current change but would still require synchronizing it after every reduction. A hard cap on existing source would require adoption-time rewrites.

CI compares directly with the event commit, including when the two tips have diverged. Local checks compare from the merge base, so a reduction that landed on the target branch after the topic forked is first applied when that reduction is integrated. Using the current topic tip as the local base would forgive growth already committed on the topic. Verify passes its resolved SHA to size in quick, default and CI modes. [Size command and ref precedence](../size.md#comparison-commit)

## 2. Renames, copies and splits

Use Git's one-to-one rename pairs across the whole change within the working directory (`git diff -M30% -l0 <base>`). This reuses the threshold for suppression moves, follows ordinary staged or committed moves, and allows edits in the same change. The old path must be gone with that exact spelling, including on case-insensitive filesystems. Its regular source blob must already have exceeded its own budget. Growing a 900-line source file to 950 while renaming it into a test still fails that move.

One split destination can inherit the old ceiling if Git pairs it. Every other new part must fit its own budget. If the original path remains, it retains its allowance. A copy cannot spend it again. Untracked destinations need staging before Git can pair them. Heavy rewrites can fall below 30%, and similar outputs can cause Git to choose a different pair. Split to budget or land a recognizable move before the rewrite. The 50% default would reject more edited moves. An explicit move manifest or flag could rescue ambiguous moves, but it would let a change choose which unrelated file inherits a deleted file's allowance and require a second validator. Owners can review the rename Git chose in the ordinary diff.

## 3. Missing history

Both modes require a resolvable commit and a provable common ancestor with HEAD. Direct mode still compares with the supplied commit itself. Missing refs, disconnected histories and shallow boundaries that prevent the comparison exit 2, even in an empty working tree. Fetch the intended branch and deepen or unshallow as needed. Reusable CI defaults to `fetch-depth: 0`. A shallow checkout with enough history for this comparison is sufficient.

Skipping on error or substituting the topic tip can admit committed growth. Applying the hard cap on a Git error would report existing debt as a regression. An event without a base (e.g. manual dispatch or the first push to a new ref) needs an explicitly chosen comparison SHA. Size rejects the reusable workflow's literal `HEAD` fallback for those events.

## 4. Migration and hooks

Upgrade the exact package pin and lockfile in a reviewed change. Compare the old and new checks against the intended integration branch. An oversized file already present at base gains its actual line count even if an old baseline omitted it. An inflated allowance above the base count loses its headroom.

- openmotion and opengame branches with a JSON baseline can leave it in place during rollout. od-platform and other branches without one need only supply the base. Keep generated/vendor exclusions under owner-reviewed `size.ignore`.
- `size --init` and `size --update` are deprecated, read-only aliases. They emit a migration note and return the actual check result. This lets scripts keep running while owners remove the flags. A silent no-op would hide failures. Deleting the flags immediately would break scripts before their owners could migrate.
- `ratchet` compares lint suppressions. `baseline move` rewrites lint suppression keys. Neither reads or writes the old size file. Retaining its stale-entry checks would still penalize shrinking, deleting or moving source.
- Hooks allow the read-only aliases and still deny bulk lint suppression writes. The old JSON path stays protected from direct agent edits for mixed-version checkouts. Neither size aliases nor suppression moves authorize a post-command change to that path. Dropping that protection now would expose branches that still use the old tool.

## 5. Release and workflow compatibility

Ship in a **minor** release (the second component in 0.x, the next minor after 0.5.0-alpha.0). The public CLI changes what passes, can newly report growth, and needs history. A patch would hide that adoption cost. A workflow major is unnecessary for a caller that deliberately upgrades its package.

Keep the reusable workflow's unflagged `od-harness size` invocation. The existing `v1` workflow already exports the exact PR, merge-group or previous push SHA in `HARNESS_BASE_REF`. Older pins ignore it and newer pins consume it. Unconditionally adding `--base` to the workflow would break older CLIs. CI scripts outside the workflow can pass `size --base <ref>` directly. Adoption happens through an explicit package upgrade. A new default-on workflow gate would require a new tag under the [versioning policy](../../README.md#versioning).

## 6. Possible follow-up for lint suppressions

A future check could run Oxlint without suppressions on a base checkout, then compare findings by path and rule with the head scan, accounting for moves. A cold comparison costs one additional full Oxlint run plus checkout, dependency and type-aware project setup as applicable. With equivalent scans this is roughly twice the lint analysis work. A cache of the base report can reduce repeated PR runs to one head scan plus report lookup. Key it by base SHA, scanning scope and tool/configuration identity, especially if the new toolchain is used on both sides. Cache failure must trigger recomputation or a setup error.

Using the base toolchain faithfully reproduces old findings but can classify rule upgrades as new debt. Using the head toolchain on both trees isolates source changes but can require dependencies or tsconfigs unavailable on the base. Keeping checked-in suppressions preserves the current reviewed upgrade behavior and has no extra base scan. Measure cold and cached runs and agree on upgrade semantics before changing that gate.

## Read-only comparison

Both implementations ran against identical HEAD content. The old CLI came from harness `1a8f626`. The new CLI used `size --base HEAD^` against the first parent.

| Checkout         | HEAD                                       | Compared with                              | Files | Old            | New  |
| ---------------- | ------------------------------------------ | ------------------------------------------ | ----: | -------------- | ---- |
| opengame         | `85b8351bc97ebb25d78482fc8667654675957cb5` | `bdf0223d51e1d0d638d6c5bc006db1a19e6a5b21` | 6,049 | 113 violations | Pass |
| openmotion pilot | `7823b14c63a4d184cc420c129af3a04f9920311a` | `d863a5502a74a09979a47052430cb2c874fae115` | 3,543 | Pass           | Pass |

The specified opengame checkout had no size JSON at HEAD. All 113 oversized files existed at the same size in its parent. Only 217 WebP assets changed. The openmotion pilot checkout was shallow. A disposable checkout at its exact HEAD supplied the parent for comparison. The old JSON had 127 entries. The change added three test files within budget and changed agent instructions and the clones setting.

## Decisions for owners

Each consumer chooses its integration ref, checks the effect on its own adoption branch, and decides when its oldest supported pin permits deleting the legacy file. Release timing, tag publication and the separate lint-suppression proposal require their own decisions.
