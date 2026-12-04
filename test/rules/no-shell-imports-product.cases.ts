import { invalid, type RuleCases } from "./case-helpers.ts";

const M = "shellImportsProduct";
const options = [
  {
    shell: ["studio/src/"],
    product: ["studio/src/motion/game/", "studio/src/super-agent/gamePublish/"],
  },
];
const shellFile = "studio/src/motion/LocaleCases.tsx";

export const cases: RuleCases = {
  valid: [
    { code: "import type { GameMeta } from './game/types';", filename: shellFile, options },
    { code: "import { type A, type B } from './game/types';", filename: shellFile, options },
    { code: "export type { A } from './game/types';", filename: shellFile, options },
    { code: "import { x } from '../utils/x';", filename: shellFile, options },
    { code: "const P = () => import('./game/GameStudio');", filename: shellFile, options },
    { code: "import { b } from './B';", filename: "studio/src/motion/game/A.tsx", options },
    { code: "import { g } from '../studio/src/motion/game/x';", filename: "gateway/x.ts", options },
    { code: "import { G } from './game/GameStudio';", filename: shellFile },
    {
      code: "import { b } from './B?raw';",
      filename: "studio/src/motion/game/A.tsx",
      options: [{ shell: ["./studio/src/"], product: ["./studio/src/motion/game/"] }],
    },
    { code: "import { x } from '../utils/x?url';", filename: shellFile, options },
    { code: "import { G } from '@/motion/game/GameStudio';", filename: shellFile, options },
    {
      code: "import { g } from '@motion/game/x';",
      filename: shellFile,
      options: [{ ...options[0], aliases: { "@": "studio/src/" } }],
    },
    {
      code: "import { g } from '~game/x';",
      filename: shellFile,
      options: [{ ...options[0], aliases: { "~": "studio/src/motion/" } }],
    },
  ],
  invalid: [
    invalid(
      "import { GameStudio } from './game/GameStudio';",
      [["import", M, { target: "studio/src/motion/game/GameStudio" }]],
      { filename: shellFile, options },
    ),
    invalid(
      "export { gameRoutes } from './game/routes';",
      [["export", M, { target: "studio/src/motion/game/routes" }]],
      { filename: shellFile, options },
    ),
    invalid(
      "const a = 1;\nexport * from './game';",
      [["export", M, { target: "studio/src/motion/game" }]],
      { filename: shellFile, options },
    ),
    invalid(
      "import './game/side-effect';",
      [["import", M, { target: "studio/src/motion/game/side-effect" }]],
      { filename: shellFile, options },
    ),
    invalid(
      "import { publish } from '../../super-agent/gamePublish/publish';",
      [["import", M, { target: "studio/src/super-agent/gamePublish/publish" }]],
      { filename: "studio/src/router/routes/index.ts", options },
    ),
    invalid(
      "import { G } from '@/motion/game/GameStudio';",
      [["import", M, { target: "studio/src/motion/game/GameStudio" }]],
      { filename: shellFile, options: [{ ...options[0], aliases: { "@/": "studio/src/" } }] },
    ),
    invalid(
      "import { G } from './game/GameStudio';",
      [["import", M, { target: "studio/src/motion/game/GameStudio" }]],
      {
        filename: shellFile,
        options: [{ shell: ["studio/src/**"], product: ["studio/src/motion/game/**"] }],
      },
    ),
    invalid(
      "import { G } from '@/motion/game/GameStudio';",
      [["import", M, { target: "studio/src/motion/game/GameStudio" }]],
      { filename: shellFile, options: [{ ...options[0], aliases: { "@": "studio/src" } }] },
    ),
    invalid(
      "import { G } from '~/game/GameStudio';",
      [["import", M, { target: "studio/src/motion/game/GameStudio" }]],
      { filename: shellFile, options: [{ ...options[0], aliases: { "~": "studio/src/motion/" } }] },
    ),
    // An alias key with a trailing slash and a target without one is joined as path segments.
    invalid(
      "import { G } from '@/motion/game/GameStudio';",
      [["import", M, { target: "studio/src/motion/game/GameStudio" }]],
      { filename: shellFile, options: [{ ...options[0], aliases: { "@/": "studio/src" } }] },
    ),
    invalid(
      "import { G } from '#app/motion/game/GameStudio';",
      [["import", M, { target: "studio/src/motion/game/GameStudio" }]],
      { filename: shellFile, options: [{ ...options[0], aliases: { "#app": "./studio/src/" } }] },
    ),
    // Bundler queries (`?raw`, `?url`) name the same module.
    invalid(
      "import shader from './game/shader.glsl?raw';",
      [["import", M, { target: "studio/src/motion/game/shader.glsl" }]],
      {
        filename: shellFile,
        options: [{ shell: ["studio/src/"], product: ["studio/src/motion/game/**/*.glsl"] }],
      },
    ),
    invalid(
      "import entry from './game?url';",
      [["import", M, { target: "studio/src/motion/game" }]],
      { filename: shellFile, options },
    ),
    invalid(
      "import logo from '@/motion/game/logo.svg?url';",
      [["import", M, { target: "studio/src/motion/game/logo.svg" }]],
      { filename: shellFile, options: [{ ...options[0], aliases: { "@/": "studio/src/" } }] },
    ),
    // Patterns written with `./` are repo-relative like the rest.
    invalid(
      "import { G } from './game/GameStudio';",
      [["import", M, { target: "studio/src/motion/game/GameStudio" }]],
      {
        filename: shellFile,
        options: [{ shell: ["./studio/src/"], product: ["./studio/src/motion/game/"] }],
      },
    ),
  ],
};
