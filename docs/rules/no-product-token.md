# od/no-product-token

The `platform-boundary` preset enables this rule as an error.

## What it reports

The rule reports configured product names in string literals, static template segments,
identifiers (including member names and object keys), JSX attribute names, quoted JSX attribute
values and JSX text. It splits values on `_`, `-`, `.`, `/`, `:`, whitespace and camelCase or
PascalCase boundaries, then compares whole tokens case-insensitively. Each node produces at most
one report. An object shorthand property reports once, and each static template segment is checked
separately. Comments and regular expression literals are outside the rule's scope.
JSX text and quoted attribute values use the source spelling, including entity references as
written.

The default configuration reports all three product references here.

```tsx
const banner = "openmotion_bf_banner";
const host = window.__OPENMOTION_HOST__;
const view = <Banner data-opengame-mode="compact" />;
```

With `motion` configured as a product, the rule also reports `motionSource` and
`/motion/api/projects`.

[`od/no-product-literal`](no-product-literal.md) checks comparisons and switches that branch on
product identity, including calls to configured product ID accessors. `od/no-product-token`
checks product names wherever they appear in the supported nodes, including outside branches.

## Why

Each product name in shared platform code ties the platform to a particular product's defaults,
routes or runtime behavior. A new product should be able to supply its own values without changes
to the platform.

## How to fix

Have the product supply its data in the product manifest (`open-design.json`) or registry, or
expose the difference as a capability the platform can query. The platform can then use those
configured values directly.

```tsx
const banner = manifest.tracking.banner;
const host = capabilities.getHost();
const view = <Banner mode={manifest.banner.mode} />;
```

## Exemptions

The rule skips `*.test.*` and `*.spec.*` files and files under `__tests__/`, `__fixtures__/`,
`fixtures/` or `e2e/`, including with Windows path separators. For reviewed files that
legitimately name products, scope an `overrides` entry to those files. For approved migration or
compatibility data, prefer an exact `allow` entry in a file-specific override.

When upgrading to a version that enables the rule, run `oxlint --suppress-all` on an otherwise
clean branch and commit the existing hits to `oxlint-suppressions.json` with the upgrade. If the
repository has no baseline, fix the hits. See [Versioning](../../README.md#versioning) for the
upgrade and ratchet policy.

## Options

```json
["error", { "products": ["opengame", "openmotion", "game", "motion"], "allow": ["/motion-api/*"] }]
```

- `products` replaces the default list (`opengame`, `openmotion`). Include short product IDs
  such as `game` and `motion` if the platform uses them.
- `allow` defaults to an empty array. Entries match the complete value of a string literal,
  quoted JSX attribute value or static template segment exactly, including case. Identifiers,
  JSX attribute names and JSX text are still checked.
