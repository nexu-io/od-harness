# od/no-product-literal

Presets: `platform-boundary`, `product`

## What it reports

Code that branches on product identity:

```ts
if (product === "opengame") …
const brand = currentProductId() === "opengame" ? "OpenGame" : "OpenMotion";
switch (scheme) { case "openmotion": … }
```

Reported: equality comparisons (`===`, `!==`, `==`, `!=`) where one side is a product id literal or a call to a product-id accessor, and `case` clauses with a product id. Plain strings, arrays and object keys are not reported.

## Why

Platform code must work for any product without naming one. Each `=== "opengame"` is a place that silently does the wrong thing for the next product and keeps product knowledge in the shell.

## How to fix

Describe the difference in the product manifest (`open-design.json`) or the product registry and read it from there, or check a capability. Brand names, URLs and feature differences are manifest data.

## Exemptions

The product registry or identity module that maps ids to manifests can be exempted with an `overrides` entry in the lint config (owner review). Inline disable comments are rejected; existing debt stays in `oxlint-suppressions.json` and may only shrink.

## Options

```json
["error", { "products": ["opengame", "openmotion"], "accessors": ["currentProductId"] }]
```

Both default to the values shown. Setting an option replaces its default.

`products` defaults to the full product names, because the short ids `game` and `motion` are also ordinary words in product code. In a platform repository the short ids are product identities too (manifest `name`, `/api/<name>/`), so list them explicitly:

```json
["error", { "products": ["opengame", "openmotion", "game", "motion"] }]
```
