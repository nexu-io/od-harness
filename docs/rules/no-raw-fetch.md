# od/no-raw-fetch

Preset: `base`

## What it reports

Calls to the global `fetch()`, including `window.fetch()`, `globalThis.fetch()` and `self.fetch()`. A local or imported `fetch` (for example from `undici`) and methods named `fetch` on other objects are not reported.

## Why

Raw `fetch` bypasses the API client: no shared base URL, auth refresh, error mapping, retries or telemetry. In opengame raw `fetch(` went from 59 to 70 call sites while the client existed.

## How to fix

Call the endpoint through the typed API client. If the endpoint is missing there, add a typed function for it in the client first.

## Exemptions

Extend `presets/test-http.json` after `base` for tests that exercise the HTTP protocol directly. It turns off only `od/no-raw-fetch` and `od/no-api-path-literal` in `**/test/**`, `**/tests/**`, `**/__tests__/**`, `**/*.test.*` and `**/*.spec.*`. Use a local override for individual smoke scripts outside those paths.

The API client layer itself (and server code that talks to upstream services, if the repository decides so) is exempted with an `overrides` entry in the lint config:

```json
{ "files": ["studio/src/api/**", "gateway/**"], "rules": { "od/no-raw-fetch": "off" } }
```

Inline disable comments are rejected; existing debt stays in `oxlint-suppressions.json` and may only shrink.

## Options

```json
["error", { "client": "studio/src/api/client.ts" }]
```

`client` only changes the message text.
