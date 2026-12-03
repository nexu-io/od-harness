import { invalid, type RuleCases } from "./case-helpers.ts";

const M = "processEnv";
const generic = { registry: "the env registry module" };

export const cases: RuleCases = {
  valid: [
    "const env = config.env;",
    "function f(process: { env: Record<string, string> }) { return process.env.X; }",
    "import process from './proc';\nprocess.env.X;",
    "const p = process.argv;",
  ],
  invalid: [
    invalid("const port = process.env.PORT;", [["process.env", M, generic]]),
    invalid("const { NODE_ENV } = process.env;", [["process.env", M, generic]]),
    invalid("const x = process['env'].X;", [["process[", M, generic]]),
    invalid(
      "const t = Number(process.env.TIMEOUT_MS ?? 30000);",
      [["process.env", M, { registry: "the env registry (shared/env.ts)" }]],
      { options: [{ registry: "shared/env.ts" }] },
    ),
  ],
};
