import { invalid, type RuleCases } from "./case-helpers.ts";

const M = "processEnv";
const generic = { registry: "the env registry module" };

export const cases: RuleCases = {
  valid: [
    "const env = config.env;",
    "function f(process: { env: Record<string, string> }) { return process.env.X; }",
    "import process from './proc';\nprocess.env.X;",
    "const p = process.argv;",
    "import { argv } from 'node:process';",
    "import { env } from './config';\nenv.X;",
    "import type { env } from 'node:process';",
    "import process from 'node:process';\nprocess.argv;",
    "const { argv } = process;",
    "const { env } = config;",
    "const e = globalThis.config.env;",
    "function f(globalThis: { process: { env: object } }) { return globalThis.process.env; }",
    "function g(process: { env: object }) { const { env } = process; return env; }",
  ],
  invalid: [
    invalid("const port = process.env.PORT;", [["process.env", M, generic]]),
    invalid("const { NODE_ENV } = process.env;", [["process.env", M, generic]]),
    invalid("const x = process['env'].X;", [["process[", M, generic]]),
    invalid("import { env } from 'node:process';", [["env", M, generic]]),
    invalid("import { env as e } from 'process';\nexport const port = e.PORT;", [
      ["env as e", M, generic],
    ]),
    invalid("export { env } from 'node:process';", [["env", M, generic]]),
    invalid("import process from 'node:process';\nconst p = process.env.PORT;", [
      ["process.env", M, generic],
    ]),
    invalid("import proc from 'process';\nconst p = proc.env.PORT;", [["proc.env", M, generic]]),
    invalid("import * as proc from 'node:process';\nconst p = proc['env'].PORT;", [
      ["proc[", M, generic],
    ]),
    invalid("const p = globalThis.process.env.PORT;", [["globalThis", M, generic]]),
    invalid("const p = window.process.env.PORT;", [["window", M, generic]]),
    invalid("const { env } = process;", [["env", M, generic]]),
    invalid("const { env: e, argv } = globalThis.process;", [["env: e", M, generic]]),
    invalid("let e;\n({ env: e } = process);", [["env: e", M, generic]]),
    invalid("import process from 'node:process';\nconst { env } = process;", [["env", M, generic]]),
    invalid(
      "const t = Number(process.env.TIMEOUT_MS ?? 30000);",
      [["process.env", M, { registry: "the env registry (shared/env.ts)" }]],
      { options: [{ registry: "shared/env.ts" }] },
    ),
  ],
};
