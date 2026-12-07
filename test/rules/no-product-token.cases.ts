import { invalid, type RuleCases } from "./case-helpers.ts";

const M = "productToken";
const game = { product: "opengame" };
const motion = { product: "openmotion" };
const named = "const value = 'openmotion';";
const shortNames = [{ products: ["game", "MOTION"] }];

export const cases: RuleCases = {
  valid: [
    "const banner = 'reopenmotion'; const motionSource = 'game';",
    "const value = /openmotion/; // opengame",
    "const value = `open${kind}motion`;",
    "const value = <Panel data-source='active'>Ready</Panel>;",
    "const view = <><OpenMotionWidget /><openmotion-element /></>;",
    "const a = v2openmotion; const b = openmotion2; const c = 'πopenmotion / ²openmotion';",
    {
      code: "const a = promotion; const b = emotion; const c = gameplay;",
      options: shortNames,
    },
    { code: named, options: shortNames },
    { code: named, options: [{ products: [] }] },
    {
      code: "const key = 'openmotion.old'; const path = `openmotion.old${prefix}`; const view = <Panel data-source='openmotion.old' />;",
      options: [{ allow: ["openmotion.old"] }],
    },
    {
      code: "const view = <Panel data-source='openmotion:&amp;' />;",
      options: [{ allow: ["openmotion:&amp;"] }],
    },
  ],
  invalid: [
    invalid("const banner = 'openmotion_bf_banner';", [["'openmotion_bf_banner'", M, motion]]),
    invalid("const host = window.__OPENMOTION_HOST__;", [["__OPENMOTION_HOST__", M, motion]]),
    invalid(
      "const a = OpenMotion; const b = openMotion; const c = OPENMotion; const d = OpenGame; const e = OPENMOTION_HOST;",
      [
        ["OpenMotion", M, motion],
        ["openMotion", M, motion],
        ["OPENMotion", M, motion],
        ["OpenGame", M, game],
        ["OPENMOTION_HOST", M, motion],
      ],
    ),
    invalid(
      "const a = getOpenGameUrl; const b = 'OpenMotion'; const c = 'prefix:op-en.mo-tion/suffix';",
      [
        ["getOpenGameUrl", M, game],
        ["'OpenMotion'", M, motion],
        ["'prefix:op-en.mo-tion/suffix'", M, motion],
      ],
    ),
    invalid("const a = v2Openmotion; const b = V2OPENMOTION; const c = openmotionV2;", [
      ["v2Openmotion", M, motion],
      ["V2OPENMOTION", M, motion],
      ["openmotionV2", M, motion],
    ]),
    ...[
      "/openmotion?tab=1",
      "?product=openmotion&tab=1",
      "/openmotion#top",
      "@openmotion/sdk",
      "Use (openmotion), please!",
      "[openmotion]+{sdk};",
      "C:\\\\openmotion\\\\app",
      "«openmotion»",
    ].map((value) => invalid(`const value = '${value}';`, [[`'${value}'`, M, motion]])),
    invalid("const route = 'product:opengame/path'; const tag = 'legacy.OPENGAME-tag';", [
      ["'product:opengame/path'", M, game],
      ["'legacy.OPENGAME-tag'", M, game],
    ]),
    invalid("const a = 'route openmotion opengame';", [["'route openmotion", M, motion]]),
    invalid(
      "const a = motionSource; const b = XMLMotionSource; const c = GameSource; const d = endGame;",
      [
        ["motionSource", M, { product: "motion" }],
        ["XMLMotionSource", M, { product: "motion" }],
        ["GameSource", M, { product: "game" }],
        ["endGame", M, { product: "game" }],
      ],
      { options: shortNames },
    ),
    invalid("const values = { openmotion, 'opengame': 1 };", [
      ["openmotion", M, motion],
      ["'opengame'", M, game],
    ]),
    invalid("const { openmotion = fallback } = registry;", [["openmotion", M, motion]]),
    invalid("class Host { #openmotion; }", [["#openmotion", M, motion]]),
    invalid("const url = `opengame/${id}/openmotion`;", [
      ["`opengame", M, game],
      ["}/openmotion", M, motion],
    ]),
    invalid(
      "const view = <Panel openmotion-mode other:opengame data-route='/openmotion/'>Openmotion beta</Panel>;",
      [
        ["openmotion-mode", M, motion],
        ["other:opengame", M, game],
        ["'/openmotion/'", M, motion],
        ["Openmotion beta", M, motion],
      ],
    ),
    invalid(
      "const view = <Panel data-source='openmotion&#95;route'>openmotion&#32;ready!</Panel>;",
      [
        ["'openmotion&#95;route'", M, motion],
        ["openmotion&#32;ready!", M, motion],
      ],
    ),
    invalid(
      "const openmotion = 'Openmotion'; const view = <Panel>openmotion</Panel>;",
      [
        ["openmotion", M, motion],
        ["'Openmotion'", M, motion],
        ["openmotion</Panel>", M, motion],
      ],
      { options: [{ allow: ["openmotion"] }] },
    ),
  ],
};
