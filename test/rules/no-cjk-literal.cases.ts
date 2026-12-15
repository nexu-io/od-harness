import { invalid, type RuleCases } from "./case-helpers.ts";

const M = "cjk";

const keywords = { options: [{ ignoreFields: ["keywords"] }] };

export const cases: RuleCases = {
  valid: [
    { code: "const data = { keywords: '本地', 'other': 1 };", ...keywords },
    {
      code: "const data = { 'keywords': [isZh ? '本地' : 'local', `默认`] as const };",
      ...keywords,
    },
    "const a = 'hello';",
    "// 中文注释\nconst a = 1;",
    "import x from './中文';",
    "type T = '中文';",
    "const a = '，。';",
    { code: "const a = '中文';", options: [{ pattern: "[\\p{Script=Hangul}]" }] },
    // Type literals held by `as` / `satisfies`, and ambient declarations, emit no code.
    "const a = x as { '标题'(): void };",
    "const b = x satisfies { new (): '标题'; '名称'(): void };",
    "const c = x as unknown as { (t: '标题'): void };",
    "declare const title = '标题';",
    "declare class A { static readonly title = '标题'; }",
    "declare module 'm' { export const t = '标题'; }",
    "declare global { const t = '标题'; }",
    "declare namespace N { const t = `标题`; }",
  ],
  invalid: [
    invalid("const data = { keywords: '本地' };", [["'本地'", M, { sample: '"本地"' }]]),
    invalid(
      "const data = { keywords: '本地', labelZh: '设置' };",
      [["'设置'", M, { sample: '"设置"' }]],
      keywords,
    ),
    invalid(
      "const data = { [keywords]: '设置', keywords: () => '标题' };",
      [
        ["'设置'", M, { sample: '"设置"' }],
        ["'标题'", M, { sample: '"标题"' }],
      ],
      keywords,
    ),
    invalid("const a = '标题';", [["'标题'", M, { sample: '"标题"' }]]),
    invalid("const b = `你好 ${name}`;", [["`你好", M, { sample: '"你好 ${}"' }]]),
    invalid("const el = <div>中文</div>;", [["中文", M, { sample: '"中文"' }]]),
    invalid('const img = <img alt="图片" />;', [['"图片"', M, { sample: '"图片"' }]]),
    invalid("const j = 'こんにちは';", [["'こんにちは'", M, { sample: '"こんにちは"' }]]),
    invalid("const x = '中'; const y = '文';", [
      ["'中'", M, { sample: '"中"' }],
      ["'文'", M, { sample: '"文"' }],
    ]),
    invalid("const a = '标题' as string;", [["'标题'", M, { sample: '"标题"' }]]),
    invalid("const b = { t: '标题' } satisfies { t: string };", [
      ["'标题'", M, { sample: '"标题"' }],
    ]),
    invalid("const c = <string>'标题';", [["'标题'", M, { sample: '"标题"' }]], {
      filename: "src/case.ts",
    }),
    invalid("class D { declare t: string; u = '标题'; }", [["'标题'", M, { sample: '"标题"' }]]),
    invalid("throw new Error('Request failed: 请求失败，请稍后重试');", [
      ["'Request", M, { sample: '"failed: 请求失败，请稍后重试"' }],
    ]),
  ],
};
