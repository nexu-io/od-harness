import { invalid, type RuleCases } from "./case-helpers.ts";

const M = "messageMatch";

export const cases: RuleCases = {
  valid: [
    "if (err.code === 'ENOENT') {}",
    "if (error instanceof TimeoutError) {}",
    "if (name.includes('x')) {}",
    "const text = message.content;\nif (text.includes('x')) {}",
    "if (msg.includes(term)) {}",
    "if (items.includes('a')) {}",
    "const m = String(count);\nif (m === '0') {}",
    {
      code: "const lower = String(error).toLowerCase();\nif (lower.includes('econnreset')) {}",
      options: [{ trackAliases: false }],
    },
  ],
  invalid: [
    invalid("if (msg.includes('timed out')) {}", [["msg.includes", M]]),
    invalid("if (err.message.startsWith('fetch failed')) {}", [["err.message", M]]),
    invalid("if (error?.message?.includes('x')) {}", [["error?.message", M]]),
    invalid("const lower = String(error).toLowerCase();\nif (lower.includes('econnreset')) {}", [
      ["lower.includes", M],
    ]),
    invalid("if (/socket hang up/i.test(err.message)) {}", [["/socket", M]]),
    invalid("if (e.message === 'Not found') {}", [["e.message", M]]),
    invalid("if ('Not found' !== errorMessage) {}", [["'Not found'", M]]),
    invalid(
      "function f(error: unknown) {\n  const m = error instanceof Error ? error.message : String(error);\n  return m.includes('quota');\n}",
      [["m.includes", M]],
    ),
    invalid("const hit = errorText.toLowerCase().match(/rate limit/);", [["errorText", M]]),
  ],
};
