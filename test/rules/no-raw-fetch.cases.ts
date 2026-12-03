import { invalid, type RuleCases } from "./case-helpers.ts";

const M = "rawFetch";
const client = { client: "the typed API client" };

export const cases: RuleCases = {
  valid: [
    "api.get('/x');",
    "function f(fetch: (u: string) => Promise<Response>) { return fetch('/x'); }",
    "import { fetch } from 'undici';\nfetch('/x');",
    "client.fetch('/x');",
    "const fetch = makeFetch();\nfetch('/x');",
    "type F = typeof globalThis.fetch;",
  ],
  invalid: [
    invalid("fetch('/x');", [["fetch", M, client]]),
    invalid("async function f(url: string) { return await window.fetch(url); }", [
      ["window.fetch", M, client],
    ]),
    invalid("globalThis.fetch(url);", [["globalThis", M, client]]),
    invalid(
      "fetch(url, { method: 'POST' });",
      [["fetch", M, { client: "the API client in studio/src/api/client.ts" }]],
      { options: [{ client: "studio/src/api/client.ts" }] },
    ),
  ],
};
