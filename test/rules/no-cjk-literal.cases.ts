import { invalid, type RuleCases } from "./case-helpers.ts";

const M = "cjk";

export const cases: RuleCases = {
  valid: [
    "const a = 'hello';",
    "// 中文注释\nconst a = 1;",
    "import x from './中文';",
    "type T = '中文';",
    "const a = '，。';",
    { code: "const a = '中文';", options: [{ pattern: "[\\p{Script=Hangul}]" }] },
  ],
  invalid: [
    invalid("const a = '标题';", [["'标题'", M, { sample: '"标题"' }]]),
    invalid("const b = `你好 ${name}`;", [["`你好", M, { sample: '"你好 ${}"' }]]),
    invalid("const el = <div>中文</div>;", [["中文", M, { sample: '"中文"' }]]),
    invalid('const img = <img alt="图片" />;', [['"图片"', M, { sample: '"图片"' }]]),
    invalid("const j = 'こんにちは';", [["'こんにちは'", M, { sample: '"こんにちは"' }]]),
    invalid("const x = '中'; const y = '文';", [
      ["'中'", M, { sample: '"中"' }],
      ["'文'", M, { sample: '"文"' }],
    ]),
    invalid("throw new Error('Request failed: 请求失败，请稍后重试');", [
      ["'Request", M, { sample: '"failed: 请求失败，请稍后重试"' }],
    ]),
  ],
};
