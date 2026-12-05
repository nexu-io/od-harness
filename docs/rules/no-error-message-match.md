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
- a call to a function named like a message getter (`getErrorMessage(e)`, `archiveErrorMessage(error)`, `errorText(err)`);
- `toLowerCase()` / `trim()` / similar on any of the above, `x ?? ""`, or a conditional with such a branch;
- unless `trackAliases` is `false`, an alias in the same file:
  - a variable initialised from any of the above, in any order (`const lower = text.toLowerCase()` may come before `const text = err.message`);
  - a parameter of a same-file function that some call passes message text to (`isOutage(lower)` makes `lower` in `function isOutage(lower: string)` message text);
  - a destructured field with the name of such a variable **only** when it is destructured from a call that receives an `errorPattern` identifier (`const { text } = errorFields(e)` when the file has `const text = err.message`); destructuring from unrelated objects (`const { text } = labels`) and imported bindings never fall back by name.

  Aliases follow scopes: a variable declared with something else (`const lower = name.toLowerCase()` in another function) is not message text because another variable of that name is, and neither is a parameter that no call passes message text to.

Reported: `includes` / `startsWith` / `endsWith` / `indexOf` / `match` / `search` with a string or regex literal, `regex.test(message)`, and equality with a non-empty string literal. Equality with `""` (`guard.message !== ""`, `x.message === ''`) checks whether there is a message, not its wording, and is not reported.

A `.message` member counts whatever its object is called. Error text travels as `failure.message`, `detail.message`, `event.message` (an `ErrorEvent`) or `normalized.message`; limiting the rule to `catch` parameters and `errorPattern` names would silently stop reporting those.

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

The rule has no type information, so a `message` field of an object that is not an error is still reported when compared with a non-empty string (`prompt.message === "Save?"`). A plain `message` or `text` identifier is not treated as error text unless it is assigned from one (chat messages are common). Alias tracking is per file and follows scopes, falling back by name only for fields destructured from a call passed an `errorPattern` identifier.
