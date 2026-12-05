# od/no-swallowed-catch

Preset: `base`

## What it reports

- A `catch` block that is empty or only returns a constant, including when the return is inside nested blocks. Comments, `;` and empty blocks do not count as handling.
- A rejection handler, `.catch(handler)` or the second argument of `.then(onFulfilled, handler)`, that has an empty body or only produces a constant.

Reported constants include `null`, booleans, numbers, `undefined`, `void …`, empty string and template literals, `{}`, `[]` and a bare `return;`.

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

- a probe with exactly two statements in `try`: a direct call (optionally `await`ed) followed by `return true`. Its `catch` must contain exactly one statement, `return false`. Assignments, increments, decrements, function expressions, arrow functions and chained calls anywhere in the call expression disqualify the probe. Plain helper calls in arguments are allowed, as in `await access(path.join(dir, file))`;
- non-empty string literals such as `'retry' as const` and non-empty template literals without interpolations, in both catch blocks and promise rejection handlers;
- a `try` block that only calls cleanup functions (`close`, `cancel`, `abort`, `destroy`, `dispose`, `release`, `rm`, `unlink`, `removeItem`, …), and `.catch()` / `.then()` on such a call: `body.cancel().catch(() => {})`;
- catch blocks and handlers that use the error or return a real fallback value (`.catch(() => defaultConfig)`, `catch (e) { return toResult(e); }`);
- a handler marked with a `// fail-open: <reason>` comment inside it, or on the line of (or just above) the `catch`.

## Why

Swallowed errors make failures invisible: a failed write followed by "success" UI, a corrupt state file silently rebuilt, telemetry that never fires. In opengame 459 such sites were counted.

## How to fix

Log with context and report to telemetry, return an explicit error result, or rethrow.

```ts
try {
  await save();
} catch (error) {
  logger.error("save failed", { error });
  telemetry.captureException(error);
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

Calls with side effects such as `writeFile`, `addAsset`, or `postMessage` can have the same syntax as a probe. Check what those calls do during code review.

The rule cannot judge whether a returned fallback is correct (`.catch(() => game)` after a failed write is still a swallowed failure); that stays a review item.
