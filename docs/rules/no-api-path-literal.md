# od/no-api-path-literal

Preset: `base`

## What it reports

String literals, template literals (by their first fixed part) and JSX attribute strings that start with an API path prefix:

```ts
const url = "/motion-api/games/" + id;
const play = `/motion-api/games/${id}/play/index.html`;
path.replace(/^\/api\//, "/motion-api/");
```

The bare prefix (`"/api"`) also counts. Module specifiers, type-only literals (including the type of `x as …` and `x satisfies …`), literals in ambient declarations (`declare …`, which emit no code) and regular expressions are not reported.

## Why

Hand-written API paths scatter knowledge of the backend layout across the UI. When a prefix or parameter changes (`rev`, `gameStartup`), every copy has to be found by hand; `'/motion-api/'` literals outside the client went from 33 to 73 in opengame.

## How to fix

Build URLs with a helper in the API client (add one if missing) and call the helper.

## Exemptions

The API client layer, and server code that defines the routes, are exempted with an `overrides` entry in the lint config (owner review). Inline disable comments are rejected; existing debt stays in `oxlint-suppressions.json` and may only shrink.

## Options

```json
["error", { "prefixes": ["/api/", "/motion-api/"], "client": "studio/src/api" }]
```

`prefixes` defaults to the value shown; `client` only changes the message text.
