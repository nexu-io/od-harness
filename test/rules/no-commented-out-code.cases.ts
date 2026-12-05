import { type RuleCases, invalid } from "./case-helpers.ts";
import samples from "./fixtures/no-commented-out-code.samples.json" with { type: "json" };

const MESSAGE = "commentedOutCode";
const research = Object.entries(samples);

export const cases: RuleCases = {
  valid: [
    ...research.filter(([id]) => id.startsWith("M")).map(([, code]) => code),
    "// POSIX (macOS & Linux)\n\n// MAX(col)\n\n// audioRow = 2\n\n// return early",
    "// return early (the cache is empty)",
    "// <div>Text</div>",
    "// <div>Text</div>\n// fallback",
    "// <div>One</div>;\n// <span>Two</span>;",
    "// Example output <Widget />",
    "// https://example.com/reference();",
    "// https://example.com/reference\n// const snippet = read();",
    "const live = 1; // cache.clear();",
    "const live = 1; /*\n  cache.clear();\n*/",
    "{} // cache.clear();",
    "const live = /* cache.clear(); */ 1;",
    "/* cache.clear(); */ const live = 1;",
    "/* cache.clear(); */ {}",
    "const markup = <main>{/* <LegacyPreview /> */}</main>;",
    "const markup = (\n  <main>\n    {/*\n      Explain why this layout uses flex.\n    */}\n  </main>\n);",
    'const text = "// cache.clear();";\nconst html = <main>// cache.clear();</main>;',
    "// fail-open: retryLater();",
    "// @ts-expect-error: fixtures load the legacy export\nconst live = read();",
    "/* eslint-disable no-debugger -- use runDebugger(); */\ndebugger;\n/* eslint-enable no-debugger */",
    "// oxlint-disable-next-line no-debugger -- use runDebugger();\ndebugger;",
    "/* fallow-ignore-file entry exports API handlers */",
    "/* html */\nconst view = `<main />`;",
    "/**\n * @example\n * ```ts\n * const item = load();\n * cache.write(item);\n * ```\n */\nexport function load() {}",
  ],
  invalid: [
    ...research
      .filter(([id]) => id.startsWith("A"))
      .map(([, code]) =>
        invalid(code, [[code.trimStart().startsWith("/*") ? "/*" : "//", MESSAGE]]),
      ),
    invalid("  // const oldValue =\n  //   loadDraft();\n  // cache.write(oldValue);", [
      ["//", MESSAGE],
    ]),
    invalid("\t// const oldValue =\r\n\t//   loadDraft();", [["//", MESSAGE]]),
    invalid("// cache.clear();\n\n// oldValue = 2;", [
      ["// cache", MESSAGE],
      ["// oldValue", MESSAGE],
    ]),
    invalid("// cache.clear();\n// @ts-expect-error\n// cache.reset();", [
      ["// cache.clear", MESSAGE],
      ["// cache.reset", MESSAGE],
    ]),
    invalid("// fail-open: warmup is optional\n// await warmCache();", [["// await", MESSAGE]]),
    invalid("// const oldValue = load();\n// oxfmt-ignore", [["// const", MESSAGE]]),
    invalid("// region.reset();", [["// region.reset", MESSAGE]]),
    invalid("// region = loadRegion();", [["// region =", MESSAGE]]),
    invalid("// region\n// cache.clear();\n// endregion", [["// cache.clear", MESSAGE]]),
    invalid("// #region Setup\n// cache.clear();\n// #endregion", [["// cache.clear", MESSAGE]]),
    invalid("/*\n * return await readDraft();\n */", [["/*", MESSAGE]]),
    invalid("/* description */ /* cache.clear(); */", [["/* cache", MESSAGE]]),
    invalid("// readDraft() {\n//   return draft;\n// }", [["// readDraft", MESSAGE]]),
    invalid("// #draft = loadDraft();", [["//", MESSAGE]]),
    invalid("// <Panel />\n// <Footer />", [["// <Panel", MESSAGE]]),
    invalid("const markup = (\n  <main>\n    {/* <LegacyPreview /> */}\n  </main>\n);", [
      ["/*", MESSAGE],
    ]),
    invalid(
      "const markup = (\n  <main>\n    {/*\n      <LegacyPreview />\n    */}\n  </main>\n);",
      [["/*", MESSAGE]],
    ),
    invalid(
      "const markup = (\n  <main>\n    {/*\n      const x = load();\n    */}\n  </main>\n);",
      [["/*", MESSAGE]],
    ),
    invalid("\u00a0// cache?.clear()", [["//", MESSAGE]]),
    invalid("// setValue(2);", [["//", MESSAGE]], { filename: "src/case.mjs" }),
  ],
};
