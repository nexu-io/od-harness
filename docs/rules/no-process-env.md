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
