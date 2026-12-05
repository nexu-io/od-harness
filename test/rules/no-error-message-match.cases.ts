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
    // Aliases follow scopes: a same-named variable elsewhere is not message text.
    "function a(error: unknown) {\n  const lower = String(error).toLowerCase();\n  return lower;\n}\nfunction b() {\n  const lower = getName();\n  return lower.includes('x');\n}",
    "const message = getMessage(e);\nif (message.startsWith('x')) {}",
    // A parameter named like an alias is message text only if a call passes message text to it.
    "const raw = err.message;\nfunction unwrapShell(raw: string) {\n  const cmd = raw.trim();\n  return cmd.match(/^sh -c/);\n}\nunwrapShell(input);",
    "const text = err.message;\nconst hit = cfg.text === 'x';",
    // Comparing with "" asks whether there is a message (od-platform B2a), not what it says.
    "if (guard.message !== '') {}",
    "if (err.message === ``) {}",
    "if ('' === msg.trim()) {}",
    // nexu-io/od-harness#5: a non-empty check on the `message` field of a plain object.
    'const valid = guard === null || (typeof guard?.message === "string" && guard.message !== "");',
    "if (x.message === '') {}",
    "if (x.message == '') {}",
    "if (err.message != '') {}",
    // Destructuring from a non-error object or importing a same-named binding must not fall back.
    "export function a(err: Error) {\n  const text = err.message;\n  return text;\n}\nexport function b(labels: { text: string }) {\n  const { text } = labels;\n  return text === 'Save';\n}",
    "import { text } from './labels';\nexport function a(err: Error) {\n  const text = err.message;\n  return text;\n}\nexport const hit = text === 'Save';",
  ],
  invalid: [
    invalid("if (msg.includes('timed out')) {}", [["msg.includes", M]]),
    invalid('if (err.message === "timeout") {}', [["err.message", M]]),
    invalid("if (err.message == 'x') {}", [["err.message", M]]),
    // `.message` counts whatever its object is called: errors travel under many names.
    invalid("if (failure.message === 'tool input is invalid JSON') {}", [["failure.message", M]]),
    invalid("if (event.message?.includes('ResizeObserver loop')) {}", [["event.message", M]]),
    invalid("if (err.message.startsWith('fetch failed')) {}", [["err.message", M]]),
    invalid("if (error?.message?.includes('x')) {}", [["error?.message", M]]),
    invalid("const lower = String(error).toLowerCase();\nif (lower.includes('econnreset')) {}", [
      ["lower.includes", M],
    ]),
    invalid("if (/socket hang up/i.test(err.message)) {}", [["/socket", M]]),
    invalid("if (e.message === 'Not found') {}", [["e.message", M]]),
    invalid("if (e.message !== ' ') {}", [["e.message", M]]),
    invalid("if ('Not found' !== errorMessage) {}", [["'Not found'", M]]),
    invalid(
      "function f(error: unknown) {\n  const m = error instanceof Error ? error.message : String(error);\n  return m.includes('quota');\n}",
      [["m.includes", M]],
    ),
    invalid("const hit = errorText.toLowerCase().match(/rate limit/);", [["errorText", M]]),
    invalid("const m = err.message;\nfunction f() {\n  return m.includes('quota');\n}", [
      ["m.includes", M],
    ]),
    invalid("function f() {\n  return m.startsWith('x');\n}\nconst m = err.message;", [
      ["m.startsWith", M],
    ]),
    // Message text reaches helpers as parameters and destructured fields under the file's names.
    invalid(
      "function isOutage(lower: string) {\n  return lower.includes('unavailable');\n}\nexport const f = (e: Error) => {\n  const lower = e.message.toLowerCase();\n  return isOutage(lower);\n};",
      [["lower.includes", M]],
    ),
    invalid(
      "const text = err.message;\nfunction g(e: unknown) {\n  const { text } = fields(e);\n  return text.includes('x');\n}",
      [["text.includes", M]],
    ),
    invalid(
      "function isRejection(text: string) {\n  const lower = text.toLowerCase();\n  return lower.includes('rejected');\n}\nfunction f(error: Error) {\n  const text = error.message;\n  return isRejection(text);\n}",
      [["lower.includes", M]],
    ),
    invalid("if (archiveErrorMessage(error).startsWith('INVALID_PROJECT_ARCHIVE')) {}", [
      ["archiveErrorMessage", M],
    ]),
    invalid("const message = getErrorMessage(e);\nif (message === 'Not found') {}", [
      ["message ===", M],
    ]),
  ],
};
