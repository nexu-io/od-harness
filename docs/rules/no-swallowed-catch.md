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

Start a line or block comment with lowercase `fail-open:` followed by a reason containing at least one non-whitespace character. Leading whitespace is fine. A bare `fail-open:`, a general explanation or a marker in the middle of the comment still reports. Place the comment inside the handler, or end it on the line of the `catch` keyword (the `catch` or `then` property for promises) or the immediately preceding line.

```ts
try {
  maximize();
} catch {
  // fail-open: the window manager may not support maximizing
}
poll().catch(() => {
  /* fail-open: the next scheduled poll will retry */
});
```

Cleanup calls listed in `cleanupCallees` are allowed without a comment. Inline disable comments are rejected.

## Options

`allowPromisifiedProbes` defaults to `false`. The `node-runtime` preset enables it in launcher paths. It extends the two-statement probe above to an awaited `promisify(fn)(...)` call with a single identifier as the factory argument and a named `promisify` import from `node:util` or `util`.

```ts
import { promisify } from "node:util";

async function signed() {
  try {
    await promisify(execFile)("codesign", args);
    return true;
  } catch {
    return false;
  }
}
```

The caller can treat a failed check as a negative result. A lone `return false` gives no such assurance. Unrelated chains, extra steps in the probe, empty catches and `.catch(() => false)` still report under this option.

```json
[
  "error",
  {
    "allowPromisifiedProbes": false,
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

## Combining launcher options

Oxlint replaces the entire rule tuple in matching overrides. Extending `node-runtime` with only a root `cleanupCallees` restores the default list in launcher files. That can hide an empty catch around `stream.close()` or report your own cleanup helper. The same override drops a root `registry` from environment diagnostics.

In the root `overrides` array, place this entry after the `node-runtime` overrides and before any single-file exemptions inside launcher directories. Putting it after an exemption for `desktop/src/env.ts`, for example, would turn the rule back on for that file. Copy your own root values into both tuples. Here `[]` keeps every cleanup call subject to the rule. For a custom allowlist such as `["customCleanup"]`, repeat that exact list instead.

```json
{
  "files": ["**/desktop/src/**", "**/electron/**", "**/launchers/**"],
  "rules": {
    "od/no-process-env": ["error", { "allowLauncherEnv": true, "registry": "shared/env.ts" }],
    "od/no-swallowed-catch": ["error", { "allowPromisifiedProbes": true, "cleanupCallees": [] }]
  }
}
```

Run `od-harness config-check` anywhere in the repository to inspect `oxlint --print-config` for the root `.oxlintrc.json`. It exits 1 for an omitted root option in a matching launcher tuple and 2 if inspection fails. It checks each of the three exact globs above separately for each rule. A single-file exemption such as `shared/env.ts` leaves the launcher check intact. A later glob with uncertain coverage skips the affected launcher checks. Review custom patterns and explicitly different values manually.
