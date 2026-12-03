import { invalid, type RuleCases } from "./case-helpers.ts";

const M = "productLiteral";

export const cases: RuleCases = {
  valid: [
    "if (kind === 'game') {}",
    "const p = { opengame: 1 };",
    "const x = 'opengame';",
    "if (mode === other) {}",
    "const ids = ['opengame', 'openmotion'];",
    { code: "if (p === 'opengame') {}", options: [{ products: ["openx"] }] },
  ],
  invalid: [
    invalid("if (product === 'opengame') {}", [["product ===", M, { what: '"opengame"' }]]),
    invalid("const n = currentProductId() === 'opengame' ? 'A' : 'B';", [
      ["currentProductId()", M, { what: '"opengame"' }],
    ]),
    invalid("if (currentProductId() !== id) {}", [
      ["currentProductId()", M, { what: "currentProductId()" }],
    ]),
    invalid("if ('openmotion' == p) {}", [["'openmotion'", M, { what: '"openmotion"' }]]),
    invalid("if (p === `opengame`) {}", [["p ===", M, { what: '"opengame"' }]]),
    invalid("switch (scheme) {\n  case 'openmotion':\n    break;\n  case 'other':\n    break;\n}", [
      ["case 'openmotion'", M, { what: '"openmotion"' }],
    ]),
    invalid("switch (currentProductId()) {\n  case 'x':\n    break;\n}", [
      ["currentProductId()", M, { what: "currentProductId()" }],
    ]),
    invalid("if (identity.current() === 'openx') {}", [["identity", M, { what: '"openx"' }]], {
      options: [{ products: ["openx"], accessors: ["current"] }],
    }),
  ],
};
