# od/no-commented-out-code

Enabled in the `base` preset.

## What it reports

The rule checks standalone block comments and runs of consecutive standalone `//` comments. It reports once per block or run when its contents parse as TSX and contain recognizable code. It tries the contents as written, inside an async function, inside a class, and as JSX children.

```tsx
// const oldValue = readCache();
// cache.write(oldValue);

/*
  return await loadDraft();
*/

const preview = (
  <main>
    {/* <LegacyPreview /> */}
    <Preview />
  </main>
);
```

Declarations, control flow, `await`, constructor calls, and member calls are signals. A semicolon can distinguish `save()` or `count = 2` from prose such as `MAX(col)` or `audioRow = 2`. Simple prose such as `return early` and plain HTML illustrations such as `<div>Text</div>` are skipped.

## Why

Inactive code makes it harder to see what runs and can become stale as the surrounding code changes. Git keeps the previous version available.

## How to fix

Delete the commented-out code. Use git history to recover old code. Move examples into documentation or tests.

## Exemptions

The rule skips trailing comments, JSDoc including `@example` blocks, URL-led comments, and tooling directives such as `eslint-disable`, `@ts-expect-error` and `fail-open:`. Tooling directives also separate adjacent comment runs.

For a file that needs to keep commented-out code, use an owner-reviewed `overrides` entry in the lint config. The `base` preset rejects inline disables for `od/*`.

## Options

This rule has no options.

## Limits

The rule can miss a code fragment if prose in the same block or run prevents it from parsing. A standalone formula, constructor signature, or syntax example can also parse as code and be reported.
