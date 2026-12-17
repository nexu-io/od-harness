import { invalid, type RuleCases } from "./case-helpers.ts";

const M = "processEnv";
const generic = { registry: "the env registry module" };

const launcher = { options: [{ allowLauncherEnv: true }] };
const strict = { options: [{ allowLauncherEnv: true, requireLauncherEnvParameter: true }] };
const configFallback =
  "const cfg = {}; const env = cfg.env ?? process.env; export const port = env.PORT;";
const factoryFallback = "const env = getConfig().env ?? process.env; export const port = env.PORT;";
const forwarded =
  "const env = { ...process.env, PATH: process.env.PATH === '' ? '' : augmentDesktopPath(process.env.PATH) }; spawn(bin, args, { env });";

export const cases: RuleCases = {
  valid: [
    { code: configFallback, ...launcher },
    { code: factoryFallback, ...launcher },
    {
      code: configFallback,
      options: [{ allowLauncherEnv: true, requireLauncherEnvParameter: false }],
    },
    {
      code: "function run(options = {}) { const env = options.env ?? process.env; return env.PORT; }",
      ...strict,
    },
    { code: "const run = (cfg) => { const env = cfg.env ?? process.env; };", ...strict },
    {
      code: "const run = function({ cfg }) { const env = cfg['env'] ?? process.env; };",
      ...strict,
    },
    {
      code: "function run(cfg) { return (cfg) => { const env = cfg.env ?? process.env; }; }",
      ...strict,
    },
    {
      code: "function run({ env = process.env } = {}, path = process.env.PATH ?? '') {}",
      ...strict,
    },
    { code: forwarded, ...strict },
    { code: "spawn(bin, { env: process.env });", ...strict },
    { code: "function start({ env = process.env } = {}) {}", ...launcher },
    { code: forwarded, ...launcher },
    { code: "function start({ env = process.env }) {}", ...launcher },
    {
      code: "function start(basePath = process.env.PATH || '', env = process.env) {}",
      ...launcher,
    },
    { code: "const env = options.env ?? process.env;", ...launcher },
    { code: "spawn(bin, {env: process.env}); fork(file, {env: {...process.env}});", ...launcher },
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
    ...[
      configFallback,
      factoryFallback,
      "const env = options.env ?? process.env;",
      "function run() { const options = {}; const env = options.env ?? process.env; }",
      "function run(options) { { const options = {}; const env = options.env ?? process.env; } }",
      "function run(options) { return () => { const env = options.env ?? process.env; }; }",
      "function run(options) { const env = options.config.env ?? process.env; }",
      "function run(getConfig) { const env = getConfig().env ?? process.env; }",
    ].map((code) => invalid(code, [["process.env", M, generic]], strict)),
    invalid(
      "function run(cfg) { const env = cfg.env ?? process.env; }",
      [["process.env", M, generic]],
      { options: [{ requireLauncherEnvParameter: true }] },
    ),
    invalid(forwarded, [
      ["process.env", M, generic],
      ["process.env", M, generic, 2],
      ["process.env", M, generic, 3],
    ]),
    invalid(
      "function start(port = process.env.OPENTV_PORT) {}",
      [["process.env", M, generic]],
      launcher,
    ),
    invalid("const {env = process.env} = options;", [["process.env", M, generic]], launcher),
    invalid(
      "const env = {...process.env}; publish({env});",
      [["process.env", M, generic]],
      launcher,
    ),
    invalid("const env = process.env; spawn(bin, {env});", [["process.env", M, generic]], launcher),
    invalid(
      "spawn(bin, {env: {...process.env, PORT: process.env.PORT}});",
      [["process.env", M, generic, 2]],
      launcher,
    ),
    invalid(
      "const devUrl = process.env.OPENTV_DESKTOP_DEV_URL?.trim();",
      [["process.env", M, generic]],
      launcher,
    ),
    invalid("const p = process.env.PATH;", [["process.env", M, generic]], launcher),
    invalid(
      "spawn(bin, {env: {PATH: process.env.PATH}});",
      [["process.env", M, generic]],
      launcher,
    ),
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
