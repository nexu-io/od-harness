# od/no-cjk-literal

Preset: `base`

## What it reports

String literals, template literals and JSX text that contain Chinese, Japanese or Korean characters (Han, Hiragana, Katakana, Hangul):

```tsx
const title = "标题";
throw new Error("请求失败");
return <span>中文</span>;
```

Comments, module specifiers and type-only literals (including the type of `x as { "标题"(): void }` and `satisfies`) are not reported, nor are literals in ambient declarations (`declare const`, `declare class`, `declare module`, `declare global`), which emit no code. CJK punctuation alone (`，。`) is not reported.

## Why

Copy hard-coded in source skips translation review and cannot follow the user's locale; logs and errors in Chinese are unreadable for part of the team and for most tooling. opengame had 1,597 such literals.

## How to fix

Move user-facing copy into the i18n catalog (every supported locale) and render it with `t("<key>")`. Write logs, error messages and identifiers in English.

## Exemptions

Tests and fixtures are excluded by the base preset: `**/*.test.*`, `**/*.spec.*`, `**/__tests__/**`, `**/__fixtures__/**` and `**/fixtures/**`. i18n catalogs differ per repository, so each repository excludes its own in the lint config (`ignorePatterns` or an `overrides` entry, owner review), as do test helpers outside those patterns. Inline disable comments are rejected; existing debt stays in `oxlint-suppressions.json` and may only shrink.

## Options

```json
[
  "error",
  { "pattern": "[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}]" }
]
```

`pattern` is a regular expression evaluated with the `u` flag.
