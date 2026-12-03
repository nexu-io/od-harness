# od/no-process-env

Preset: `base`

## What it reports

`process.env` (and `process["env"]`) where `process` is the global. A local or imported `process` is not reported.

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
