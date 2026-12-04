# od/no-shell-imports-product

Preset: `platform-boundary`

## What it reports

A static `import`, `export … from` or `export * from` in a **shell** file whose target resolves into a **product** directory:

```ts
// studio/src/motion/LocaleCases.tsx (shell)
import { GameStudio } from "./game/GameStudio"; // studio/src/motion/game/ is product
```

Not reported: `import type` / `export type` (all specifiers type-only), dynamic `import()` (the registry's lazy entry point), files that are themselves inside a product directory, and files outside `shell`.

## Why

The platform loads products through the product registry and talks to them through the contract and shell SDK. A static import from shell into product code makes the shell bundle depend on the product, blocks moving the product into its own package, and is how boundaries erode one import at a time.

## How to fix

Reach the product through the registry (a lazy `import()` in the registry entry) and shared contracts or the shell SDK. If the shell needs data from the product, add it to the product manifest or a contract type.

## Exemptions

The split itself is configuration: the `shell` and `product` options in the lint config are owner-reviewed. Known edges during the migration stay in `oxlint-suppressions.json` until the boundary work removes them. Inline disable comments are rejected.

## Options

**The rule is inactive until both `shell` and `product` are set**: enabling it through the `platform-boundary` preset alone checks nothing and reports nothing. After configuring it, check that one known shell-to-product import is reported.

```json
[
  "error",
  {
    "shell": ["studio/src/"],
    "product": ["studio/src/motion/game/", "studio/src/super-agent/gamePublish/"],
    "aliases": { "@/": "studio/src/" }
  }
]
```

- `shell`, `product`: repo-relative path patterns. `dir/` matches the directory and everything below it; globs support `**`, `*` and `?` (`dir/**` also matches `dir`); anything else is an exact path. A leading `./` is ignored (`./studio/src/` is `studio/src/`). A file is shell when it matches `shell` and does not match `product`.
- `aliases`: import specifier prefix → repo-relative path prefix, for path aliases such as `@/`. An alias matches whole path segments: `"@"` matches `@` and `@/motion/x` but not packages such as `@scope/pkg` or `@motion/game`, and `"@/"` matches specifiers that start with `@/`. The rest of the specifier is joined to the target as path segments, so a trailing slash on the key or the target does not matter (`"@/": "studio/src"` and `"@": "studio/src/"` resolve `@/motion/x` to `studio/src/motion/x`). Other bare specifiers (packages) are never product paths.

A bundler query on the specifier (`./game/logo.svg?url`, `./shader.glsl?raw`) is removed before resolving: it names the same module.

Paths are relative to the directory the linter runs in, so run Oxlint from the repository root.
