import { invalid, type RuleCases } from "./case-helpers.ts";

const M = "apiPath";
const motion = { prefix: '"/motion-api/"', client: "the typed API client" };
const api = { prefix: '"/api/"', client: "the typed API client" };

export const cases: RuleCases = {
  valid: [
    "import x from '/api/x';",
    "const a = 'api/x';",
    "const b = '/apix';",
    "type P = '/api/games';",
    "const re = /^\\/api\\//;",
    "const u = `${base}/api/x`;",
    { code: "const u = '/api/x';", options: [{ prefixes: ["/v1/"] }] },
    // Type literals held by `as` / `satisfies`, and ambient declarations, emit no code.
    "const a = x as { '/api/x'(): void };",
    "const b = x satisfies { '/api/x'(): void };",
    "declare const URL = '/api/x';",
    "declare class A { static readonly url = '/api/x'; }",
    "declare namespace N { const u = '/api/x'; }",
  ],
  invalid: [
    invalid("const u = '/motion-api/games/' + id;", [["'/motion-api", M, motion]]),
    invalid("const u = `/motion-api/games/${id}/play/index.html`;", [["`/motion-api", M, motion]]),
    invalid("fetchJson('/api/settings');", [["'/api", M, api]]),
    invalid("const a = '/api/x' as const;", [["'/api", M, api]]),
    invalid("const b = { u: '/api/x' } satisfies { u: string };", [["'/api", M, api]]),
    invalid("const root = '/api';", [["'/api", M, api]]),
    invalid('const a = <a href="/api/download">x</a>;', [['"/api', M, api]]),
    invalid("const p = url.replace(/^\\/api\\//, '/motion-api/');", [
      ["'/motion-api/'", M, motion],
    ]),
    invalid(
      "const u = '/v1/x';",
      [["'/v1/x'", M, { prefix: '"/v1/"', client: "the API client in studio/src/api" }]],
      {
        options: [{ prefixes: ["/v1/"], client: "studio/src/api" }],
      },
    ),
  ],
};
