# od/no-process-env

Preset: `base`

## What it reports

Reading `process.env` from the process object, in any of these forms:

```ts
process.env.PORT; // also process["env"]
globalThis.process.env.PORT; // also window.process, self.process, global.process
import { env } from "node:process"; // also "process", `env as e`, and `export { env } from`
import process from "node:process"; // then process.env; also `import * as p from "process"`
const { env } = process; // also `{ env: e }` and `({ env } = process)`
```

A local `process` (a parameter or variable) and a `process` imported from another module are not reported, nor are other members of `process` (`process.argv`).

## Why

Scattered `process.env.X` reads give a variable no declared type, default, owner or documentation, and each call site parses it differently. The opengame backend reads 95 distinct variables from 50 files, 22 of them added in the measured window.

## How to fix

Declare each variable once in the env registry module (name, type, default, description) and import the typed value from there.

## Exemptions

The env registry module is exempted with an `overrides` entry in the lint config, as are build scripts and config files if the repository decides so (owner review). Inline disable comments are rejected; existing debt stays in `oxlint-suppressions.json` and may only shrink.

## Options

```json
["error", { "registry": "shared/env.ts" }]
```

`registry` only changes the message text.

`allowLauncherEnv` defaults to `false`. Extend `presets/node-runtime.json` after `base` to enable it under `**/desktop/src/**`, `**/electron/**` and `**/launchers/**`. For other layouts, target the entry points directly.

```json
{
  "files": ["scripts/start.ts"],
  "rules": { "od/no-process-env": ["error", { "allowLauncherEnv": true }] }
}
```

This permits three launcher patterns.

- Inject the whole environment as a parameter default (including `{ env = process.env }`) or use `const env = options.env ?? process.env` with a parameter of the nearest function.
- Default a parameter to `process.env.PATH`, optionally with `|| ""` or `?? ""`.
- Pass `env: process.env` or spread the environment into a child process's `env` object, inline or in a local `const` object. The same object can rebuild `PATH` from `process.env.PATH`.

```ts
const env = { ...process.env, PATH: augmentDesktopPath(process.env.PATH) };
spawn(binary, args, { env });
```

The rule matches the final call name (`spawn`, `exec`, `execFile`, their synchronous variants or `fork`) and looks for an inline options object in argument two or three. A same-named helper can match. The rule checks direct reads only. A business variable like `process.env.PORT` still reports even inside a parameter default or a forwarded object. Review how the injected environment is used downstream.

### Require a launcher parameter

In 0.9, `requireLauncherEnvParameter` defaults to `true`, including in `node-runtime`. It affects only the `const env = options.env ?? process.env` fallback with `allowLauncherEnv` enabled. Move the default into a function parameter or pass the environment explicitly.

```ts
function launch(options: { env?: NodeJS.ProcessEnv } = {}) {
  const env = options.env ?? process.env;
  return spawn(binary, args, { env });
}
```

To restore the previous behavior during [migration](../upgrading.md#breaking-in-09), add a later override with both options. Repeat any custom `registry`. The `false` setting is deprecated and removal is planned no earlier than 0.10.

```json
{
  "files": ["**/desktop/src/**", "**/electron/**", "**/launchers/**"],
  "rules": {
    "od/no-process-env": [
      "error",
      { "allowLauncherEnv": true, "requireLauncherEnvParameter": false }
    ]
  }
}
```

Keep `allowLauncherEnv: true` in that tuple. Without it, `requireLauncherEnvParameter` (either value) has no effect and the override still replaces the preset tuple, so every launcher read reports again. `od-harness config-check` prints a note for such a launcher override without changing its exit code.

The receiver of `.env` must be an identifier bound to a parameter of the nearest function. Arrow functions, defaulted parameters and destructured parameter bindings qualify. TypeScript wrappers on the receiver (`options!.env`, `(options as Config).env`, `(options satisfies Config).env`) and a `type` or `interface` with the parameter's name, in the same or an inner block, do not change the result. A class `static {}` block is not part of the enclosing function, so a fallback inside it is reported even when the outer function has the parameter; a function declared inside the block can still take the options as its own parameter. `od-harness doctor --upgrade` previews these fallbacks with the same receiver and scope rules. Expect new reports at `process.env` for top-level fallbacks, local objects (including ones that shadow a parameter), parameters captured from outer functions or read in a class static block, nested properties and factory results such as `getConfig().env`. Pass the options into the launcher explicitly or use the registry. Parameter defaults, `PATH` handling and child process forwarding are unchanged.

### Limits

Keep this exemption scoped to launcher entry points. These downstream reads escape the direct check when `allowLauncherEnv` is enabled.

```ts
function launch(env = process.env) {
  return env.PORT; // unchecked parameter
}
function start(options = {}) {
  const env = options.env ?? process.env;
  return env.PORT; // unchecked alias even with requireLauncherEnvParameter
}
const direct = process.env.PORT; // reported
```

If you set `registry` at the root, repeat it in the launcher override. See [Combining launcher options](no-swallowed-catch.md#combining-launcher-options) and run `od-harness config-check`.
