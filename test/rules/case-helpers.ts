// One case format for both runners: test/rule-tester.test.ts feeds it to ESLint's RuleTester,
// test/oxlint-conformance.test.ts runs the same cases through the Oxlint CLI.

const DEFAULT_FILENAME = "src/case.tsx";

export interface ExpectedError {
  messageId: string;
  data?: Record<string, string>;
  line: number;
  column: number;
}

export interface ValidCase {
  code: string;
  filename?: string;
  options?: unknown[];
}

export interface InvalidCase extends ValidCase {
  errors: ExpectedError[];
}

export interface RuleCases {
  valid: (string | ValidCase)[];
  invalid: InvalidCase[];
}

/**
 * Expected error located at the `occurrence`-th match of `needle` in `code` (1-based line and
 * column in UTF-16 code units, which is what ESLint reports).
 */
function at(
  code: string,
  needle: string,
  messageId: string,
  data?: Record<string, string>,
  occurrence = 1,
): ExpectedError {
  let index = -1;
  for (let i = 0; i < occurrence; i++) {
    index = code.indexOf(needle, index + 1);
    if (index === -1) throw new Error(`needle ${JSON.stringify(needle)} not found in case`);
  }
  const before = code.slice(0, index);
  const line = before.split("\n").length;
  const column = index - before.lastIndexOf("\n");
  const error: ExpectedError = { messageId, line, column };
  if (data) error.data = data;
  return error;
}

/** Shorthand for an invalid case whose errors are all located with `at`. */
export function invalid(
  code: string,
  errors: [needle: string, messageId: string, data?: Record<string, string>, occurrence?: number][],
  extra: Omit<ValidCase, "code"> = {},
): InvalidCase {
  return {
    code,
    ...extra,
    errors: errors.map(([needle, messageId, data, occurrence]) =>
      at(code, needle, messageId, data, occurrence),
    ),
  };
}

export function normalizeValid(
  c: string | ValidCase,
): Required<Pick<ValidCase, "code" | "filename">> & ValidCase {
  const base = typeof c === "string" ? { code: c } : c;
  return { ...base, filename: base.filename ?? DEFAULT_FILENAME };
}
