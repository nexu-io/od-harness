import { invalid, type RuleCases } from "./case-helpers.ts";

const M = "localeBranch";

export const cases: RuleCases = {
  valid: [
    "const e = isZh ? title : undefined;",
    "const f = /^zh/.test(locale) ? 'a' : 'b';",
    "const g = title ? 'non-locale' : 'branch';",
    "const h = isZh ? '' : ' ';",
    "if (isZh) { doSomething(); }",
    {
      code: "const zh = locale.startsWith('zh');\nconst c = zh ? 'A' : 'B';",
      options: [{ trackAliases: false }],
    },
    { code: "const a = isZh ? 'a' : 'b';", options: [{ aliasPattern: "^useZh$" }] },
    // Aliases follow scopes: a same-named variable elsewhere is not a locale test.
    "function a() {\n  const zh = locale.startsWith('zh');\n  return zh;\n}\nfunction b(zh: boolean) {\n  return zh ? 'A' : 'B';\n}",
    "const zh = locale.startsWith('zh');\nconst c = cfg.zh === 'x' ? 'A' : 'B';",
    // Sameness checks do not pick a language (od-platform B2a, the openmotion language picker).
    "const r = next === locale ? hostOk(next) : hostErr('INVALID_PARAMS', `unsupported locale ${locale}`);",
    "if (value !== locale) track('settings', 'language_change');",
    "const s = locale === settings.locale ? 'same' : 'changed';",
  ],
  invalid: [
    invalid("const a = isZh ? '标题' : 'Title';", [["isZh", M]]),
    invalid("const b = locale === 'zh-CN' ? `你好 ${t}` : `Hello ${t}`;", [["locale ===", M]]),
    invalid("const zh = locale.startsWith('zh');\nconst c = zh ? 'A' : 'B';", [["zh ?", M]]),
    invalid("const isChinese = useI18n().locale === 'zh-CN';\nconst d = !isChinese ? 'x' : 'y';", [
      ["!isChinese", M],
    ]),
    invalid("if (useI18n().locale.startsWith('zh')) {\n  console.log('zh');\n}", [
      ["useI18n()", M],
    ]),
    invalid("const el = <div title={isZh ? '中' : 'en'} />;", [["isZh", M]]),
    invalid("const h = isGame && isZh ? 'g' : 'G';", [["isGame", M]]),
    invalid("const s = isZh ? <span>中文</span> : <span>English</span>;", [["isZh", M]]),
    invalid("const x = (locale as string) === 'zh' ? 'a' : 'b';", [["(locale", M]]),
    invalid("const zh = locale.startsWith('zh');\nfunction f() {\n  return zh ? 'A' : 'B';\n}", [
      ["zh ?", M],
    ]),
    invalid(
      "function f() {\n  const zh = !en;\n  return zh ? 'A' : 'B';\n}\nconst en = locale.startsWith('en');",
      [["zh ?", M]],
    ),
    invalid("const a = locale === DEFAULT_LOCALE ? 'Title' : 'Titel';", [["locale ===", M]]),
    invalid("const b = locale !== Locale.ZhCN ? 'a' : 'b';", [["locale !==", M]]),
    invalid("const zhTag = 'zh-CN';\nconst c = zhTag === locale ? 'a' : 'b';", [["zhTag ===", M]]),
    invalid("const d = isZh === true ? 'a' : 'b';", [["isZh ===", M]]),
    invalid("const a = useZh ? 'a' : 'b';", [["useZh", M]], {
      options: [{ aliasPattern: "^useZh$" }],
    }),
    // Imported bindings and their members count as fixed values (including mutable imports such as
    // `currentLocale` — copy belongs in the i18n catalog rather than a locale branch).
    invalid(
      "import { zhCN } from './locales';\nexport const t = (locale: string) => (locale === zhCN ? 'A' : 'B');",
      [["locale ===", M]],
    ),
    invalid(
      "import { locales } from './locales';\nexport const t = (locale: string) => (locale === locales.zhCN ? 'A' : 'B');",
      [["locale ===", M]],
    ),
    invalid(
      "import { currentLocale } from './store';\nexport const t = (locale: string) => (locale === currentLocale ? 'A' : 'B');",
      [["locale ===", M]],
    ),
  ],
};
