# od/no-locale-branch

Preset: `base`

## What it reports

A conditional (`? :` or `if`) whose test is derived from the locale and where either branch contains non-empty copy (a string literal, a template literal or JSX text):

```tsx
const title = isZh ? "标题" : "Title";
const greeting = locale === "zh-CN" ? `你好 ${name}` : `Hello ${name}`;
if (useI18n().locale.startsWith("zh")) { … "…" … }
```

"Derived from the locale" means, looking through `!`, `&&`, `||`, parentheses and TypeScript wrappers:

1. an identifier matching `aliasPattern` (default `^is(Zh|Chinese|Cn|CN|En|English)$`);
2. an equality comparison between a value that mentions `locale` (an identifier or a `.locale` member such as `useI18n().locale`) and a fixed value: a literal, a template without expressions, a constant name (`DEFAULT_LOCALE`, `Locale.ZhCN`), an imported binding or member on one (`zhCN`, `locales.zhCN`), or a same-file `const` bound to a string;
3. `startsWith` / `endsWith` / `includes` called on such a value;
4. a same-file `const`/`let` alias of any of the above (`const zh = locale.startsWith("zh")`, declared before or after its use), unless `trackAliases` is `false`. Aliases follow scopes: a same-named variable in another function, or a parameter that shadows the alias, is not the alias.

A bare mention such as `/^zh/.test(locale)` does not count, nor does comparing two local/parameter values that are not fixed (`next === locale`, `value !== locale`, `locale === settings.locale`): that asks whether they are the same locale, whatever it is, and picks no language. Comparing with **any** imported value (or member on an imported binding) counts as a locale branch—even if the import holds a mutable value such as `currentLocale`—because copy should come from the i18n catalog (`t()`) or a locale-keyed table rather than a branch on locale.

## Why

Branching on the locale hard-codes one translation per branch, skips translation review and breaks as soon as a third locale exists. The `isZh` alias is the main way around name-based checks (zh branches grew from 59 to 1,023 after the switch), which is why aliases are tracked.

## How to fix

Move the copy into the i18n catalog for every supported locale and render it with `t()`:

```tsx
const { t } = useI18n();
const title = t("studio.header.title");
```

Values that are not copy (URLs, number formats) go into a locale-keyed table read by key, not into a branch.

## Exemptions

Inline `eslint-disable` / `oxlint-disable` comments for `od/*` rules are rejected by `eslint-comments/no-restricted-disable`. Existing debt is recorded in `oxlint-suppressions.json` when the repository adopts the rule and may only shrink. A file that legitimately needs locale branches is exempted with an `overrides` entry in the lint config, which the owner reviews.

## Options

```json
["error", { "trackAliases": true, "aliasPattern": "^is(Zh|Chinese|Cn|CN|En|English)$" }]
```

## Limits

Alias tracking is per file and follows scopes. Ported from the prototype of the linter evaluation ([ADR 0001](../decisions/0001-oxlint.md)), where ESLint and Oxlint reported identical lines on opengame (399) and openmotion (73).
