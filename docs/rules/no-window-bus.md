# od/no-window-bus

Preset: `base`

## What it reports

Using the global object as an untyped event bus:

- `dispatchEvent(...)` on `window`, `document`, `globalThis` or `self` (or the bare global `dispatchEvent`);
- `new CustomEvent(...)` anywhere (reported once, on the dispatch, when it is dispatched on a global object);
- `addEventListener` / `removeEventListener` on those objects for an application event name, that is, a name containing anything other than letters (`"motion:account-changed"`, `"od-theme"`). The name may be a literal or a same-file string `const`.

Standard DOM events (`resize`, `visibilitychange`, `DOMContentLoaded`) and events on elements (`el.dispatchEvent(new Event("change"))`) are not reported.

## Why

Global string events have no types, no single owner and no check that every event has both a sender and a listener. In opengame `window.dispatchEvent` went from 20 to 37 sites and `motion:account-changed` from 5 to 14, and dead listeners appeared.

## How to fix

Share state through a typed store or context, or call the owning module's API. If a cross-app event is really needed, declare it in the event registry and use its typed emit/subscribe helpers.

## Exemptions

Events declared in the registry can be listed in `allowEvents`. The registry module itself is exempted with an `overrides` entry in the lint config (owner review). Inline disable comments are rejected; existing debt stays in `oxlint-suppressions.json` and may only shrink.

## Options

```json
["error", { "allowEvents": ["od:ready"] }]
```

## Limits

Application events whose names are plain letters (`"accountchanged"`) look like DOM events and are not reported when only listened to.
