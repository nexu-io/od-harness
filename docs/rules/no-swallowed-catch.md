# od/no-swallowed-catch

Preset: `base`

## What it reports

- A `catch` block that is empty or only returns a constant. Comments, `;` and empty blocks do not count as handling.
- A rejection handler, `.catch(handler)` or the second argument of `.then(onFulfilled, handler)`, that has an empty body or only produces a constant.

A constant is a value that carries nothing about the error: a literal (`null`, `false`, `0`, `""`, `"none"`), `undefined`, `void …`, a template literal without expressions, `{}` or `[]`, or no value at all (`return;`).

```ts
try {
  await save();
} catch {}
try {
  return JSON.parse(text);
} catch {
  return null;
}
const state = await readState().catch(() => null);
const config = await load().then(parse, () => ({}));
```

Not reported:

- a `try` block that only calls cleanup functions (`close`, `cancel`, `abort`, `destroy`, `dispose`, `release`, `rm`, `unlink`, `removeItem`, …), and `.catch()` / `.then()` on such a call: `body.cancel().catch(() => {})`;
- catch blocks and handlers that use the error or return a real fallback value (`.catch(() => defaultConfig)`, `catch (e) { return toResult(e); }`);
- a handler marked with a `// fail-open: <reason>` comment inside it, or on the line of (or just above) the `catch`.

## Why

Swallowed errors make failures invisible: a failed write followed by "success" UI, a corrupt state file silently rebuilt, telemetry that never fires. In opengame 459 such sites were counted.

## How to fix

Log with context and report to telemetry, return an explicit error result, or rethrow. If the caller can genuinely proceed, say why in code:

```ts
try {
  await warmCache();
} catch (error) {
  // fail-open: the cache only speeds up the first paint; the page loads without it
  logger.warn("cache warm-up failed", { error });
}
```

## Exemptions

`// fail-open: <reason>` (the reason is required). Cleanup calls listed in `cleanupCallees` are allowed without a comment. Inline disable comments are rejected.

## Options

```json
[
  "error",
  {
    "cleanupCallees": [
      "abort",
      "cancel",
      "close",
      "destroy",
      "disconnect",
      "dispose",
      "kill",
      "release",
      "removeItem",
      "revokeObjectURL",
      "rm",
      "rmSync",
      "rmdir",
      "rmdirSync",
      "terminate",
      "unlink",
      "unlinkSync"
    ]
  }
]
```

## Limits

The rule cannot judge whether a returned fallback is correct (`.catch(() => game)` after a failed write is still a swallowed failure); that stays a review item.
