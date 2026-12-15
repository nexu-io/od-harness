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
3. `startsWith` / `endsWith` / `includes` matching the locale with something fixed: such a value matched against a fixed value (`locale.startsWith("zh")`, `locale.startsWith(ZH_PREFIX)`), or looked up in a list that can be read in the file (`["zh-CN", "zh-TW"].includes(locale)`, `"zh-CN,zh-TW".includes(locale)`, or a same-file `const` bound to either);
4. a same-file `const`/`let` alias of any of the above (`const zh = locale.startsWith("zh")`, declared before or after its use), unless `trackAliases` is `false`. Aliases follow scopes: a same-named variable in another function, or a parameter that shadows the alias, is not the alias.

A bare mention such as `/^zh/.test(locale)` does not count, nor does comparing two local/parameter values that are not fixed (`next === locale`, `value !== locale`, `locale === settings.locale`): that asks whether they are the same locale, whatever it is, and picks no language.

The same holds for matching (3): `supported.includes(locale)`, `SUPPORTED_LOCALES.includes(locale)` (an imported or computed list, whose content the rule cannot read), `locale.startsWith(prefix)`, `path.endsWith(locale)` and a template with expressions are not reported. Nor are comparisons that do not ask which locale it is: its type or length (`typeof locale === "string"`, `locale.length === 2`), whether there is one (`locale === ""`, `locale != null`; a call compared with `null`, such as `locale.match(/^zh/) !== null`, still counts), and a position in a list that cannot be read (`supported.indexOf(locale) === 0`).

Comparing with **any** imported value (or member on an imported binding) counts as a locale branch—even if the import holds a mutable value such as `currentLocale`—because copy should come from the i18n catalog (`t()`) or a locale-keyed table rather than a branch on locale.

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

`ignoreFields` defaults to `[]`. It excludes literal values in named data fields from the search for copy. With `["keywords"]`, `{ keywords: isZh ? "本地" : "local" }` is allowed. A branch containing other copy still reports. See the [path and field example](no-cjk-literal.md#chinese-first-products) for matching details. Configure each rule separately.

## Limits

Only values named `locale`, `.locale` members and the aliases above are followed: `navigator.language` or `userLocale === "zh"` is not seen, and `switch (locale)` is not checked. Alias tracking is per file and follows scopes. Ported from the prototype of the linter evaluation ([ADR 0001](../decisions/0001-oxlint.md)), where ESLint and Oxlint reported identical lines on opengame (399) and openmotion (73).
