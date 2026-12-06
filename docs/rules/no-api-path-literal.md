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

String literals and templates without substitutions are allowed in these routing forms:

- Registration with `get`, `post`, `put`, `patch`, `delete`, `head`, `options`, `connect`, `trace`, `all` or `use` takes the path first. A later argument must be an inline function, or a handler reference, factory call, array or spread on a receiver named `app`, `router`, `routes`, `server`, `hono` or `fastify`. The same receiver names allow `route(path, subApp)` and `route(path).get(handler)`.
- Registration with `on` takes the path second after a literal HTTP method or an array of literal HTTP methods. The same handler check applies.
- Path dispatch covers equality and inequality in either operand order, the first argument to `startsWith`, and a `switch` case when the value being checked is named `pathname` or is a property with that name.

The rule uses syntax and spelling to recognize routers. For a member receiver such as `service.router`, it uses the final property name. Receivers named `axios`, `ky` and `client` are always checked. A differently named HTTP client with an inline callback can match the registration pattern. A custom router with only a named handler, a route configured through an object and dispatch on a different property such as `req.path` can still report. Calls such as `fetch("/api/x")` and `axios.get("/api/x")`, URL construction and exported path constants continue to report.

Use an owner-reviewed `overrides` entry in the lint config for the API client layer and routing forms outside these patterns. Inline disable comments are rejected. Existing debt stays in `oxlint-suppressions.json` and may only shrink.

## Options

```json
["error", { "prefixes": ["/api/", "/motion-api/"], "client": "studio/src/api" }]
```

`prefixes` defaults to the value shown; `client` only changes the message text.
