import { invalid, type RuleCases } from "./case-helpers.ts";

const M = "localeBranch";

const keywords = { options: [{ ignoreFields: ["keywords"] }] };

export const cases: RuleCases = {
  valid: [
    { code: "const data = { keywords: isZh ? '本地' : 'local' };", ...keywords },
    { code: "if (isZh) add({keywords: ['本地']});", ...keywords },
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
    // nexu-io/od-harness#5: validating a requested locale against the one the host supports.
    'const p = {\n  setLocale: ({ locale: next }) =>\n    next === locale\n      ? hostOk({ locale })\n      : hostErr("INVALID_PARAMS", `the shell only offers ${locale}`),\n};',
    // Matching one value with another picks no language.
    "const a = supported.includes(locale) ? locale : 'en';",
    "if (NON_ENGLISH_LOCALES.includes(locale)) { load(`./${locale}.js`); }",
    "import { supported } from './locales';\nexport const a = (locale: string) => (supported.includes(locale) ? locale : 'en');",
    "const list = getLocales();\nconst a = list.includes(locale) ? locale : 'en';",
    "const a = locale.startsWith(prefix) ? 'a' : 'b';",
    "const a = locale.startsWith(other.locale) ? 'a' : 'b';",
    "const a = path.endsWith(locale) ? path : `${path}/${locale}`;",
    "const a = url.includes(`/${locale}/`) ? url : 'x';",
    "const ok = supported.includes(locale);\nconst a = ok ? 'a' : 'b';",
    "const a = supported.indexOf(locale) === 0 ? 'first' : 'other';",
    // Type, presence and length checks do not ask which locale it is.
    "const a = typeof input.locale === 'string' && input.locale.trim() ? input.locale.trim() : 'en';",
    "const a = locale === null ? 'en' : locale;",
    "const a = locale != null ? locale : 'en';",
    "const a = locale === '' ? 'en' : locale;",
    "const a = locale.trim() !== `` ? locale : 'en';",
    "const a = locale.length === 0 ? 'en' : locale;",
  ],
  invalid: [
    invalid("const data = { keywords: isZh ? '本地' : 'local' };", [["isZh", M]]),
    invalid(
      "const data = { keywords: isZh ? '本地' : 'local', title: isZh ? '设置' : 'Settings' };",
      [["isZh", M, {}, 2]],
      keywords,
    ),
    invalid("if (isZh) add({keywords: '本地', title: '设置'});", [["isZh", M]], keywords),
    invalid("const data = { keywords: () => isZh ? '标题' : 'Title' };", [["isZh", M]], keywords),
    invalid('const a = locale === "zh" ? "你好" : "Hello";', [["locale ===", M]]),
    invalid('const a = isZh ? "你好" : "Hello";', [["isZh", M]]),
    invalid("const a = locale == 'zh-CN' ? 'a' : 'b';", [["locale ==", M]]),
    invalid("if (locale === 'ja') { show('こんにちは'); }", [["locale ===", M]]),
    invalid("const a = locale.startsWith('zh') ? '你好' : 'Hello';", [["locale.startsWith", M]]),
    invalid("const a = locale?.toLowerCase().endsWith('-cn') ? 'a' : 'b';", [["locale?.", M]]),
    invalid("const a = ['zh-CN', 'zh-TW'].includes(locale) ? '你好' : 'Hello';", [["['zh-CN'", M]]),
    invalid("const zhTags = ['zh-CN'] as const;\nconst a = zhTags.includes(locale) ? 'a' : 'b';", [
      ["zhTags.includes", M],
    ]),
    invalid("const a = [Locale.ZhCN, Locale.ZhTW].includes(locale) ? 'a' : 'b';", [["[Locale", M]]),
    invalid("const zh = 'zh';\nconst a = locale.startsWith(zh) ? 'a' : 'b';", [
      ["locale.startsWith", M],
    ]),
    invalid("const a = locale.startsWith(ZH_PREFIX) ? 'a' : 'b';", [["locale.startsWith", M]]),
    invalid("const a = 'zh-CN,zh-TW'.includes(locale) ? 'a' : 'b';", [["'zh-CN", M]]),
    invalid("const a = locale.indexOf('zh') === 0 ? 'a' : 'b';", [["locale.indexOf", M]]),
    invalid("const a = locale.match(/^zh/) !== null ? 'a' : 'b';", [["locale.match", M]]),
    invalid("const a = locale.startsWith('zh') === false ? 'a' : 'b';", [["locale.startsWith", M]]),
    invalid("const a = typeof locale === 'string' && locale === 'zh' ? 'a' : 'b';", [
      ["typeof", M],
    ]),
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
