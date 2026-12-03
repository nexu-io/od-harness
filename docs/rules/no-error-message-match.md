# od/no-error-message-match

Preset: `base`

## What it reports

Decisions that depend on the wording of an error message:

```ts
if (msg.includes("timed out")) …
if (err.message.startsWith("fetch failed")) …
if (/socket hang up/i.test(err.message)) …
if (error.message === "Not found") …
const lower = String(error).toLowerCase();
if (lower.includes("econnreset")) …
```

An expression holds error message text when it is:

- a `.message` member (`err.message`, `error?.message`);
- an identifier matching `identifierPattern` (default, case-insensitive: `msg`, `errMsg`, `errorMessage`, `errText`, `errorText`, …);
- `String(e)` where `e` matches `errorPattern` (default `e`, `err`, `error`, `ex`, `exc`, `exception`, `cause`);
- `toLowerCase()` / `trim()` / similar on any of the above, `x ?? ""`, or a conditional with such a branch;
- a same-file variable initialised from any of the above (unless `trackAliases` is `false`).

Reported: `includes` / `startsWith` / `endsWith` / `indexOf` / `match` / `search` with a string or regex literal, `regex.test(message)`, and equality with a string literal.

## Why

The producer of the error does not know anyone depends on its wording. When it is reworded the branch, or the telemetry attribution built on it, silently stops matching. opengame's `tracking/tool-fields.ts` alone attributes errors through 121 such `includes` calls on gateway error text.

## How to fix

Give the error a stable machine-readable signal at the source (an error `code`, a typed error class checked with `instanceof`, or a structured result) and branch on that.

## Exemptions

Adapters for third-party errors that expose nothing but text belong in one module that maps them to codes; that module is exempted with an `overrides` entry in the lint config (owner review). Inline disable comments are rejected; existing debt stays in `oxlint-suppressions.json` and may only shrink.

## Options

```json
[
  "error",
  {
    "identifierPattern": "^(?:msg|err(?:or)?_?(?:msg|message|text))$",
    "errorPattern": "^(?:e|err|error|ex|exc|exception|cause)$",
    "trackAliases": true
  }
]
```

## Limits

A plain `message` or `text` identifier is not treated as error text unless it is assigned from one (chat messages are common). Alias tracking is per file and by name.
