# Draft issue for oxc-project/oxc: JS plugins, `column: -1` in `context.report` throws on line 1

Status: draft, not filed. od-harness works around it in `src/eslint-comments/` (see [adopting](../adopting.md#3-clean-up-what-cannot-be-baselined)). Remove the wrapper once a fixed Oxlint version is pinned.

---

**Title:** `linter/plugins`: `loc` with `column: -1` throws "out of range offset" on line 1 and drops every JS plugin diagnostic for the file

## Summary

ESLint accepts a report location with `column: -1`. `@eslint-community/eslint-plugin-eslint-comments` relies on it: for a directive comment that names no rule (`/* eslint-disable */`, `// eslint-disable-next-line`) its rules report at `{ line, column: -1 }` so that the report sits before the directive and the directive cannot suppress it ([`toForceLocation`](https://github.com/eslint-community/eslint-plugin-eslint-comments/blob/main/lib/internal/utils.js)).

In Oxlint's JS plugin runtime, `getOffsetFromLineColumn` deliberately allows a negative column (its comment cites `func-call-spacing` producing `column: -1`), but adds it to the line's start offset:

- on line 1 the offset is -1, which throws `RangeError: Line/column pair translates to an out of range offset`. Oxlint then reports "Error running JS plugin" for the file and **every JS plugin rule loses its diagnostics for that file**, not only the rule that reported;
- on later lines the offset is the previous line's line break, so the diagnostic is shown at the end of the previous line.

## Reproduction

Oxlint 1.96.0, Node 24.21.0, macOS. Files in one directory:

`plugin.mjs`

```js
// Reports every comment at column -1 of its first line, like eslint-plugin-eslint-comments
// does for directives that name no rule.
export default {
  meta: { name: "repro" },
  rules: {
    "negative-column": {
      create(context) {
        for (const comment of context.sourceCode.getAllComments()) {
          context.report({
            loc: { start: { line: comment.loc.start.line, column: -1 }, end: comment.loc.end },
            message: "comment",
          });
        }
        return {};
      },
    },
    other: {
      create(context) {
        return {
          Program(node) {
            context.report({ node, message: "other rule ran" });
          },
        };
      },
    },
  },
};
```

`.oxlintrc.json`

```json
{
  "plugins": [],
  "categories": { "correctness": "off" },
  "jsPlugins": ["./plugin.mjs"],
  "rules": { "repro/negative-column": "error", "repro/other": "error" }
}
```

`line1.js`

```js
// first line
export const a = 1;
```

`line2.js`

```js
export const a = 1;
// second line
```

```console
$ oxlint line1.js line2.js
line1.js: error: Error running JS plugin. File path: …/line1.js RangeError: Line/column pair translates to an out of range offset at getOffsetFromLineColumn (…/oxlint/dist/lint.js:12213:54) at report (…/oxlint/dist/lint.js:12084:16) …
line2.js:1:20: error repro(negative-column): comment
line2.js:1:1: error repro(other): other rule ran
```

`repro/other` reports nothing for `line1.js`, and `line2.js`'s report is on line 1.

ESLint 10.16.0 with the same plugin (`Linter#verify`):

```text
line1.js 1:0 repro/negative-column
line1.js 1:1 repro/other
line2.js 1:1 repro/other
line2.js 2:0 repro/negative-column
```

## Expected

Like ESLint: a negative column means "before the first character of that line". The diagnostic is reported on that line (column 0 or 1), other rules keep their diagnostics, and a disable directive that starts on that line does not suppress it.

## Notes

- Clamping the offset to the line start (`Math.max(lineStartIndices[line - 1], offset)`) fixes the crash and the wrong line.
- Suppression also matters. In 1.96.0, a JS plugin diagnostic at column 0 whose span ends inside the directive comment (`{ start: { line: 1, column: 0 }, end: comment.loc.end }`) is suppressed by `/* eslint-disable */` and `// eslint-disable-line` on that line; a zero-width diagnostic at column 0 is not. If the fix keeps the original `end`, eslint-comments' reports for rule-less directives would be suppressed by the directives they report, silently.
- Workaround used by od-harness: wrap the plugin's rules and rewrite `loc` with a negative start column to a zero-width location at column 0 before calling `context.report`.
