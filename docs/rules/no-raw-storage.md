# od/no-raw-storage

Preset: `base`

## What it reports

References to the global `localStorage` or `sessionStorage`, directly, as `window.` / `globalThis.` / `self.` members (also computed, `window["localStorage"]`), or destructured from those objects:

```ts
localStorage.getItem("k");
const s = window.sessionStorage;
const t = globalThis["localStorage"];
const { localStorage: ls } = window;
if (typeof sessionStorage !== "undefined") …
```

Not reported: object keys, class members (fields, methods, `accessor`), enum members and labels (`localStorage:` and `break localStorage`) named `localStorage`; parameters, imports and local variables that shadow the global; type-only positions (`typeof localStorage` in a type, the type of `x as { localStorage(): void }`) and ambient declarations (`declare …`), which emit no code.

## Why

Raw storage access bypasses the storage wrapper: no key prefixing per product, no handling of quota errors or private mode, and no single place to migrate keys. Once products run inside the shell, storage goes through the shell SDK, which prefixes keys per product; every raw access is a migration hazard.

## How to fix

Read and write through the repository's storage wrapper (`studio/src/utils/safeStorage.ts` in opengame and openmotion). Inside the shell, use the shell SDK storage capability. Set the `wrapper` option so the diagnostic names the wrapper file.

## Exemptions

Use an owner-reviewed `overrides` entry in the lint config for the wrapper:

```json
{ "files": ["studio/src/utils/safeStorage.ts"], "rules": { "od/no-raw-storage": "off" } }
```

Inline disable comments are rejected; existing debt stays in `oxlint-suppressions.json` and may only shrink.

## Options

```json
["error", { "wrapper": "studio/src/utils/safeStorage.ts" }]
```

`wrapper` only changes the message text.
