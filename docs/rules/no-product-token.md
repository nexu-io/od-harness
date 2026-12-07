# od/no-product-token

The `platform-boundary` preset enables this rule as an error.

## What it reports

The rule reports configured product names in string literals, static template segments,
identifiers (including member names and object keys), JSX attribute names, quoted JSX attribute
values and JSX text. It splits values on runs of characters that are neither Unicode letters nor
Unicode numbers, and at camelCase, PascalCase and acronym boundaries. It compares contiguous
sequences of whole tokens after joining them and converting them to lowercase. For example,
`OpenMotion`, `OPENMotion` and `open-motion` all match `openmotion`.

Digits stay with adjacent letters unless a case boundary or separator splits the token.
`openmotion2` and `v2openmotion` are single tokens, while `v2Openmotion`, `V2OPENMOTION`
and `openmotionV2` all contain the token `openmotion` after lowercasing.

Each node produces at most one report. An object shorthand property reports once, and each
static template segment is checked separately. Comments, regular expression literals and JSX
tag names are outside the rule's scope. JSX text and quoted attribute values use the source
spelling, so `openmotion&#95;route` matches `openmotion` at the `&` separator.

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

The preset turns this rule off for `*.test.*`, `*.spec.*` and `*.fixture.*` files and for files
under `__tests__/`, `__fixtures__/`, `__mocks__/`, `fixtures/` or `e2e/` at any depth relative
to the repository's root lint config. The root config can re-enable the rule for these paths
through `overrides`. Inline disable comments are rejected. Scope owner-reviewed exemptions to
the files that legitimately name products. For approved migration or compatibility data, use an
exact `allow` entry in a file-specific override.

When upgrading a repository without `oxlint-suppressions.json`, fix the hits or add owner-reviewed
config exemptions as part of the upgrade. Repositories with an existing baseline can run
`oxlint --suppress-all` on an otherwise clean branch and commit the updated baseline with the
upgrade. See [Versioning](../../README.md#versioning) for the upgrade and ratchet policy.

## Options

```json
["error", { "products": ["opengame", "openmotion", "game", "motion"], "allow": ["/motion-api/*"] }]
```

- `products` replaces the default list (`opengame`, `openmotion`). Include short product IDs
  such as `game` and `motion` if the platform uses them.
- `allow` defaults to an empty array. Entries match the complete value of a string literal,
  quoted JSX attribute value or static template segment exactly, including case. Identifiers,
  JSX attribute names and JSX text are still checked.
- An `overrides` entry replaces the rule's configuration instead of merging with the root
  options. An override that re-enables the rule or adds `allow` entries must repeat `products`,
  or it falls back to the default list.
