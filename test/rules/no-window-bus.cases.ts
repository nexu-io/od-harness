import { invalid, type RuleCases } from "./case-helpers.ts";

const M = "windowBus";

export const cases: RuleCases = {
  valid: [
    "window.addEventListener('resize', onResize);",
    "document.addEventListener('visibilitychange', f);",
    "document.addEventListener('DOMContentLoaded', f);",
    "el.dispatchEvent(new Event('change'));",
    "window.addEventListener(name, f);",
    "bus.dispatchEvent(x);",
    "function f(window: EventTarget, e: Event) { window.dispatchEvent(e); }",
    {
      code: "window.dispatchEvent(new CustomEvent('od:ready'));\nwindow.addEventListener('od:ready', f);",
      options: [{ allowEvents: ["od:ready"] }],
    },
  ],
  invalid: [
    invalid("window.dispatchEvent(new Event('motion:account-changed'));", [
      ["window", M, { what: "window.dispatchEvent()" }],
    ]),
    invalid("window.dispatchEvent(new CustomEvent('x', { detail }));", [
      ["window", M, { what: "window.dispatchEvent()" }],
    ]),
    invalid("const evt = new CustomEvent('od:open');", [
      ["new CustomEvent", M, { what: "new CustomEvent()" }],
    ]),
    invalid("window.addEventListener('motion:account-changed', f);", [
      ["window", M, { what: 'window.addEventListener("motion:account-changed")' }],
    ]),
    invalid(
      "const INLINE_AUDIO_EVENT = 'od:inline-audio';\nwindow.removeEventListener(INLINE_AUDIO_EVENT, f);",
      [["window", M, { what: 'window.removeEventListener("od:inline-audio")' }]],
    ),
    invalid("document.dispatchEvent(e);", [["document", M, { what: "document.dispatchEvent()" }]]),
    invalid("dispatchEvent(new Event('x'));", [
      ["dispatchEvent", M, { what: "window.dispatchEvent()" }],
    ]),
    invalid("el.dispatchEvent(new CustomEvent('x'));", [
      ["new CustomEvent", M, { what: "new CustomEvent()" }],
    ]),
  ],
};
