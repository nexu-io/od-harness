import { invalid, type RuleCases } from "./case-helpers.ts";

const M = "rawStorage";
const generic = "the repository's storage wrapper";

export const cases: RuleCases = {
  valid: [
    "const foo = { localStorage: 1 };\nfoo.localStorage;",
    "function f(localStorage: Storage) { return localStorage.getItem('a'); }",
    "import { localStorage } from './storage';\nlocalStorage.getItem('a');",
    "type T = typeof localStorage;",
    "const x = obj.sessionStorage;",
    "const localStorage = createStore();\nlocalStorage.getItem('a');",
    "class A { localStorage = 1; }",
    "function g(window: { localStorage: Storage }) { return window.localStorage; }",
    // Names that are not references to the global.
    "class B { accessor localStorage = 1; }",
    "abstract class C { abstract sessionStorage: Storage; abstract accessor localStorage: number; }",
    "localStorage: for (;;) { break localStorage; }",
    "sessionStorage: while (a) { continue sessionStorage; }",
    "enum E { localStorage }",
    "const { localStorage: ls } = config;",
    "const s = obj['localStorage'];",
    "function h(window: Record<string, Storage>) { return window['localStorage']; }",
    // Type literals held by `as` / `satisfies`, and ambient declarations, emit no code.
    "const a = x as { localStorage(): void };",
    "const b = x satisfies { sessionStorage(): Storage };",
    "declare namespace N { const s = localStorage; }",
  ],
  invalid: [
    invalid("const v = localStorage.getItem('k');", [
      ["localStorage", M, { name: "localStorage", wrapper: generic }],
    ]),
    invalid("const s = window.sessionStorage;", [
      ["sessionStorage", M, { name: "sessionStorage", wrapper: generic }],
    ]),
    invalid("globalThis.localStorage.setItem('a', 'b');", [
      ["localStorage", M, { name: "localStorage", wrapper: generic }],
    ]),
    invalid("if (typeof sessionStorage !== 'undefined') sessionStorage.clear();", [
      ["sessionStorage", M, { name: "sessionStorage", wrapper: generic }],
      ["sessionStorage", M, { name: "sessionStorage", wrapper: generic }, 2],
    ]),
    invalid("const s = window['localStorage'];", [
      ["'localStorage'", M, { name: "localStorage", wrapper: generic }],
    ]),
    invalid("globalThis[`sessionStorage`].clear();", [
      ["`sessionStorage`", M, { name: "sessionStorage", wrapper: generic }],
    ]),
    invalid("const { localStorage: ls } = window;", [
      ["localStorage", M, { name: "localStorage", wrapper: generic }],
    ]),
    invalid("const { sessionStorage } = globalThis;", [
      ["sessionStorage", M, { name: "sessionStorage", wrapper: generic }],
    ]),
    invalid("const { ['localStorage']: ls } = self;", [
      ["'localStorage'", M, { name: "localStorage", wrapper: generic }],
    ]),
    invalid("let ls;\n({ localStorage: ls } = window);", [
      ["localStorage", M, { name: "localStorage", wrapper: generic }],
    ]),
    invalid("function f({ sessionStorage: s } = window) { return s; }", [
      ["sessionStorage", M, { name: "sessionStorage", wrapper: generic }],
    ]),
    invalid("const o = { [localStorage.key(0) ?? 'k']: 1, [sessionStorage]: 2 };", [
      ["localStorage", M, { name: "localStorage", wrapper: generic }],
      ["sessionStorage", M, { name: "sessionStorage", wrapper: generic }],
    ]),
    invalid("class K { [localStorage]() {} }", [
      ["localStorage", M, { name: "localStorage", wrapper: generic }],
    ]),
    invalid(
      "export const read = (k: string) => localStorage.getItem(k);",
      [
        [
          "localStorage",
          M,
          { name: "localStorage", wrapper: "the wrapper in `studio/src/utils/safeStorage.ts`" },
        ],
      ],
      { options: [{ wrapper: "studio/src/utils/safeStorage.ts" }] },
    ),
  ],
};
