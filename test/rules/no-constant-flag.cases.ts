import { invalid, type RuleCases } from "./case-helpers.ts";

const M = "constantFlag";

export const cases: RuleCases = {
  valid: [
    "let trailersEnabled = false;",
    "function f() {\n  const debugEnabled = true;\n  return debugEnabled;\n}",
    "const enabled = true;",
    "const trailersEnabled = flags.trailers;",
    "const MAX_COUNT = 5;",
    "const isReady = true;",
  ],
  invalid: [
    invalid("const trailersEnabled = false;", [
      ["trailersEnabled", M, { name: "trailersEnabled", value: "false" }],
    ]),
    invalid("export const SHOW_STARTER_GIFT_BAR = true;", [
      ["SHOW_STARTER_GIFT_BAR", M, { name: "SHOW_STARTER_GIFT_BAR", value: "true" }],
    ]),
    invalid("const NEW_NAV_ENABLED = !0;", [
      ["NEW_NAV_ENABLED", M, { name: "NEW_NAV_ENABLED", value: "true" }],
    ]),
    invalid("const betaFlag = true as const;", [
      ["betaFlag", M, { name: "betaFlag", value: "true" }],
    ]),
    invalid("const enableFoo = false, other = 1;", [
      ["enableFoo", M, { name: "enableFoo", value: "false" }],
    ]),
    invalid("const debugMode = true;", [["debugMode", M, { name: "debugMode", value: "true" }]], {
      options: [{ pattern: "debug[A-Z]\\w*" }],
    }),
  ],
};
