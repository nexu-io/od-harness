# od/no-constant-flag

Preset: `base`

## What it reports

A module-level `const` whose name reads like a feature toggle and whose value is a boolean literal (`true`, `false`, `!0`, `!1`, optionally `as const`):

```ts
const trailersEnabled = false;
export const SHOW_STARTER_GIFT_BAR = true;
const NEW_NAV_ENABLED = !0;
```

Default name pattern: `…Enabled`, `…Disabled`, `…Flag`, `…_ENABLED`, `…_DISABLED`, `…_FLAG`, `ENABLE_…`, `DISABLE_…`, `FEATURE_…`, `FF_…`, `SHOW_…`, `HIDE_…`, `USE_…`, `enable…`, `disable…`, `show…`, `hide…`. `let` declarations and constants inside functions are not reported.

## Why

A hard-coded toggle has no owner or expiry, cannot be switched per environment, and its dead branch stays in the bundle. New entries and replaced navigation items should go through the flag registry instead.

## How to fix

Register the flag in the feature-flag registry (owner, expiry date, default off) and read it from there. If the decision is final, delete the constant and the branch it guards.

## Exemptions

None inline: disable comments are rejected. A constant that is not a toggle should be renamed so it does not read like one. The rule has almost no existing debt (one or two hits per repository), so it is meant to block from day one.

## Options

```json
["error", { "pattern": "<regular expression for the name, anchored automatically>" }]
```
