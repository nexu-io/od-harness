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
    invalid(
      "export const read = (k: string) => localStorage.getItem(k);",
      [
        [
          "localStorage",
          M,
          { name: "localStorage", wrapper: "the wrapper in studio/src/utils/safeStorage.ts" },
        ],
      ],
      { options: [{ wrapper: "studio/src/utils/safeStorage.ts" }] },
    ),
  ],
};
