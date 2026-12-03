import { invalid, type RuleCases } from "./case-helpers.ts";

const M = "swallowed";
const block = { what: "this empty catch block" };
const handler = { what: "this .catch() handler" };

export const cases: RuleCases = {
  valid: [
    "try { a(); } catch (e) { log(e); }",
    "try { a(); } catch {\n  // fail-open: the cache is optional\n}",
    "try { fs.unlinkSync(p); } catch {}",
    "async function f() { try { await rm(dir, { recursive: true }); } catch {} }",
    "p.catch((e) => report(e));",
    "body.cancel().catch(() => {});",
    "// fail-open: best-effort telemetry\nvoid track().catch(() => undefined);",
    "p.catch(() => fallbackValue);",
    "p.catch(() => {\n  return defaultConfig;\n});",
    "p.catch(() => {\n  // fail-open: the preview is decorative\n  return null;\n});",
  ],
  invalid: [
    invalid("try { a(); } catch (e) {}", [["catch", M, block]]),
    invalid("try { a(); } catch {\n  /* ignore */\n}", [["catch", M, block]]),
    invalid("try { a(); b(); } catch {}", [["catch", M, block]]),
    invalid("p.catch(() => null);", [["() =>", M, handler]]),
    invalid("p.catch(() => undefined);", [["() =>", M, handler]]),
    invalid("p.catch(() => false);", [["() =>", M, handler]]),
    invalid("p.catch(() => ({}));", [["() =>", M, handler]]),
    invalid("p.catch(() => []);", [["() =>", M, handler]]),
    invalid("p.catch(() => {});", [["() =>", M, handler]]),
    invalid("p.catch(() => void 0);", [["() =>", M, handler]]),
    invalid("p.catch(function () {\n  return;\n});", [["function", M, handler]]),
    invalid("const state = await readState()\n  .catch(() => null);", [["() =>", M, handler]]),
    invalid("try { fs.unlinkSync(p); } catch {}", [["catch", M, block]], {
      options: [{ cleanupCallees: [] }],
    }),
  ],
};
