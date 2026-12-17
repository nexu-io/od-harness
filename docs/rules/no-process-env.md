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

- Inject the whole environment as a parameter default (including `{ env = process.env }`) or use `const env = options.env ?? process.env`.
- Default a parameter to `process.env.PATH`, optionally with `|| ""` or `?? ""`.
- Pass `env: process.env` or spread the environment into a child process's `env` object, inline or in a local `const` object. The same object can rebuild `PATH` from `process.env.PATH`.

```ts
const env = { ...process.env, PATH: augmentDesktopPath(process.env.PATH) };
spawn(binary, args, { env });
```

The rule matches the final call name (`spawn`, `exec`, `execFile`, their synchronous variants or `fork`) and looks for an inline options object in argument two or three. A same-named helper can match. The rule checks direct reads only. A business variable like `process.env.PORT` still reports even inside a parameter default or a forwarded object. Review how the injected environment is used downstream.

Keep this exemption scoped to launcher entry points. These downstream reads escape the direct check when `allowLauncherEnv` is enabled.

```ts
function launch(env = process.env) {
  return env.PORT; // unchecked parameter
}
const env = options.env ?? process.env;
const port = env.PORT; // unchecked alias
const direct = process.env.PORT; // reported
```

If you set `registry` at the root, repeat it in the launcher override. See [Combining launcher options](no-swallowed-catch.md#combining-launcher-options) and run `od-harness config-check`.
