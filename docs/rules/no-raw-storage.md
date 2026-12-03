# od/no-raw-storage

Preset: `base`

## What it reports

References to the global `localStorage` or `sessionStorage`, directly or as `window.` / `globalThis.` / `self.` members:

```ts
localStorage.getItem("k");
const s = window.sessionStorage;
if (typeof sessionStorage !== "undefined") …
```

Not reported: object keys and class fields named `localStorage`, parameters, imports and local variables that shadow the global, and type-only positions (`typeof localStorage` in a type).

## Why

Raw storage access bypasses the storage wrapper: no key prefixing per product, no handling of quota errors or private mode, and no single place to migrate keys. Once products run inside the shell, storage goes through the shell SDK, which prefixes keys per product; every raw access is a migration hazard.

## How to fix

Read and write through the repository's storage wrapper (in opengame/openmotion: `studio/src/utils/safeStorage.ts`). Set the `wrapper` option so the message names it.

## Exemptions

The wrapper itself is exempted with an `overrides` entry in the lint config:

```json
{ "files": ["studio/src/utils/safeStorage.ts"], "rules": { "od/no-raw-storage": "off" } }
```

Inline disable comments are rejected; existing debt stays in `oxlint-suppressions.json` and may only shrink.

## Options

```json
["error", { "wrapper": "studio/src/utils/safeStorage.ts" }]
```

`wrapper` only changes the message text.
