import { invalid, type RuleCases } from "./case-helpers.ts";

const M = "swallowed";
const block = { what: "this empty catch block" };
const constant = { what: "this catch block, which only returns a constant," };
const handler = { what: "this .catch() handler" };
const then = { what: "this .then() rejection handler" };

const probe =
  "import { promisify } from 'node:util'; async function signed() { try { await promisify(execFile)('codesign', args); return true; } catch { return false; } }";
const probes = { options: [{ allowPromisifiedProbes: true }] };

export const cases: RuleCases = {
  valid: [
    { code: probe, ...probes },
    "try { maximize(); } catch { /* fail-open: the window manager may not support maximize */ }",
    "try { poll(); } catch {\n // fail-open: the next poll retries\n}",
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
    "try { a(); } catch {\n  ;\n  // fail-open: the cache is optional\n}",
    "function f() { try { return a(); } catch (e) { return fallback(e); } }",
    "function f() { try { return a(); } catch (e) { report(e); return null; } }",
    "function f() {\n  try {\n    return a();\n  } catch {\n    // fail-open: the badge is optional\n    return null;\n  }\n}",
    "function f() { try { fs.unlinkSync(p); } catch { return false; } return true; }",
    "function f() { try { process.kill(pid, 0); return true; } catch { return false; } }",
    "async function f() { try { await access(p); return true; } catch { return false; } }",
    "async function f() { try { await access(path.join(dir, file)); return true; } catch { return false; } }",
    "async function f() { try { await writeFile(p, data); return true; } catch { return false; } }",
    "function f() { try { fs.writeFileSync(p, data); return true; } catch { return false; } }",
    'function f() { try { execFileSync("which", [cmd]); return true; } catch { return false; } }',
    "function f() { try { check(); return true as const; } catch { return false as const; } }",
    "function f() { try { check?.(); return (true); } catch (e) { return (false); } }",
    "function f() { try { check(); return true; } catch { return false; } finally { cleanup(); } }",
    "function f() { try { return a(); } catch { return 'x' as const; } }",
    "function f() { try { return a(); } catch { return `none`; } }",
    "p.catch(() => 'retry');",
    "p.catch(() => { return `none`; });",
    "p.then(ok, () => `unavailable`);",
    "p.then(ok, (e) => report(e));",
    "p.then(ok);",
    "p.then(() => null);",
    "body.cancel().then(ok, () => null);",
    "// fail-open: prefetch only\np.then(ok, () => undefined);",
    "p.catch(() => /x/);",
  ],
  invalid: [
    invalid(probe, [["catch", M, constant]]),
    invalid(probe.replace("node:util", "./helpers"), [["catch", M, constant]], probes),
    invalid(probe.replace("await ", ""), [["catch", M, constant]], probes),
    invalid(
      probe.replace("return true;", "save(); return true;"),
      [["catch", M, constant]],
      probes,
    ),
    invalid(probe.replace("return false;", "return true;"), [["catch", M, constant]], probes),
    invalid("try { poll(); } catch { /* fail-open:  */ }", [["catch", M, block]], probes),
    invalid("try { poll(); } catch { /* retry on next poll */ }", [["catch", M, block]], probes),
    invalid("save().catch(() => false);", [["() =>", M, handler]], probes),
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
    invalid("try { a(); } catch { ; }", [["catch", M, block]]),
    invalid("try { a(); } catch { ;; {} }", [["catch", M, block]]),
    invalid("function f() { try { return a(); } catch { return null; } }", [
      ["catch", M, constant],
    ]),
    invalid("function f() { try { return a(); } catch (e) { return; } }", [["catch", M, constant]]),
    invalid("function f() { try { return a(); } catch { ; return false; } }", [
      ["catch", M, constant],
    ]),
    invalid("function f() { try { return a(); } catch { return 0; } }", [["catch", M, constant]]),
    invalid("function f() { try { return a(); } catch { return ''; } }", [["catch", M, constant]]),
    invalid("function f() { try { return a(); } catch { return -1; } }", [["catch", M, constant]]),
    invalid("function f() { try { return a(); } catch { return ``; } }", [["catch", M, constant]]),
    invalid("function f() { try { if (a()) return true; return b(); } catch { return false; } }", [
      ["catch", M, constant],
    ]),
    invalid(
      "async function f() { try { const payload = encode(data); await writeFile(p, payload); return true; } catch { return false; } }",
      [["catch", M, constant]],
    ),
    invalid(
      "function f() { try { data = encode(data); fs.writeFileSync(p, data); return true; } catch { return false; } }",
      [["catch", M, constant]],
    ),
    invalid("function f() { try { check(x = 1); return true; } catch { return false; } }", [
      ["catch", M, constant],
    ]),
    invalid(
      "function f() { try { ((x = check) as typeof check)(); return true; } catch { return false; } }",
      [["catch", M, constant]],
    ),
    invalid("function f() { try { check(x++); return true; } catch { return false; } }", [
      ["catch", M, constant],
    ]),
    invalid(
      "function f() { try { check({ count: --x }); return true; } catch { return false; } }",
      [["catch", M, constant]],
    ),
    invalid(
      "function f() { try { check(function () {}); return true; } catch { return false; } }",
      [["catch", M, constant]],
    ),
    invalid(
      "function f() { try { (() => { a(); b(); })(); return true; } catch { return false; } }",
      [["catch", M, constant]],
    ),
    invalid("function f() { try { a().b(); return true; } catch { return false; } }", [
      ["catch", M, constant],
    ]),
    invalid(
      "function f() { try { new URL(s).toString(); return true; } catch { return false; } }",
      [["catch", M, constant]],
    ),
    invalid("function f() { try { check(a()?.b.c()); return true; } catch { return false; } }", [
      ["catch", M, constant],
    ]),
    invalid("function f() { try { a()(); return true; } catch { return false; } }", [
      ["catch", M, constant],
    ]),
    invalid("function f() { try { a(); b(); return true; } catch { return false; } }", [
      ["catch", M, constant],
    ]),
    invalid("function f() { try { result = check(); return true; } catch { return false; } }", [
      ["catch", M, constant],
    ]),
    invalid(
      "function f() { try { const result = check(); return true; } catch { return false; } }",
      [["catch", M, constant]],
    ),
    invalid(
      "function f() { try { if (pid) process.kill(pid, 0); return true; } catch { return false; } }",
      [["catch", M, constant]],
    ),
    invalid("function f() { try { new URL(input); return true; } catch { return false; } }", [
      ["catch", M, constant],
    ]),
    invalid("function f() { try { void check(); return true; } catch { return false; } }", [
      ["catch", M, constant],
    ]),
    invalid("function f() { try { { check(); } return true; } catch { return false; } }", [
      ["catch", M, constant],
    ]),
    invalid("function f() { try { check(); return true; } catch { { return false; } } }", [
      ["catch", M, constant],
    ]),
    invalid("function f() { try { check(); return true; } catch { return false; ; } }", [
      ["catch", M, constant],
    ]),
    invalid("function f() { try { return true; } catch { return false; } }", [
      ["catch", M, constant],
    ]),
    invalid("function f() { try { a(); return true; } catch { return true; } }", [
      ["catch", M, constant],
    ]),
    invalid("function f() { try { a(); return true; } catch {} }", [["catch", M, block]]),
    invalid("function f() { try { a(); } catch { ; { {} { return null; } } } }", [
      ["catch", M, constant],
    ]),
    invalid("p.catch(() => 0);", [["() =>", M, handler]]),
    invalid("p.catch(() => '');", [["() =>", M, handler]]),
    invalid("p.catch(() => {\n  return ``;\n});", [["() =>", M, handler]]),
    invalid("p.catch(() => { { return null; } });", [["() =>", M, handler]]),
    invalid("p.then(ok, () => -1);", [["() =>", M, then]]),
    invalid("p.then(ok, () => -'1');", [["() =>", M, then]]),
    invalid("p.catch(() => {\n  ;\n});", [["() =>", M, handler]]),
    invalid("p.then(ok, () => null);", [["() =>", M, then]]),
    invalid("p.then(undefined, function () {});", [["function", M, then]]),
    invalid("const v = await load().then((r) => r.json(), () => ({}));", [["() =>", M, then]]),
  ],
};
