# Draft issue for oxc-project/oxc: JS plugins, `getDisableDirectives()` skips multi-line `disable-line` while Rust applies it

Status: draft, not filed. od-harness works around it in `src/eslint-comments/wrapper.ts`. Remove the multi-line `disable-line` check once a fixed Oxlint version is pinned.

---

**Title:** `linter/plugins`: multi-line `/* oxlint-disable-line ... */` block comments suppress diagnostics in Rust but are omitted from `sourceCode.getDisableDirectives().directives`

## Summary

Oxlint's Rust directive parser (`DisableDirectives`) and its JS plugin runtime (`sourceCode.getDisableDirectives()`) disagree on multi-line `disable-line` block comments such as:

```js
export const x = foo; /* oxlint-disable-line repro/ban-foo
 */
```

- Rust's `DirectiveKind::DisableLine` handler does not check whether the comment spans multiple lines; it creates a disabled interval covering the line up to `comment_span.start` and suppresses matching diagnostics on that line.
- JS's `getDisableDirectives()` checks `type === "disable-line" && comment.loc.start.line !== comment.loc.end.line`, appends an entry to `problems`, and skips pushing the directive into `directives`.

Because `@eslint-community/eslint-plugin-eslint-comments` (including `no-restricted-disable`) only inspects `getDisableDirectives().directives` (`lib/internal/disabled-area.js:154`), and Oxlint does not surface `getDisableDirectives().problems` as diagnostics on its own, a multi-line `/* oxlint-disable-line <rule>\n*/` comment silently suppresses restricted rules and exits 0.

## Source locations

Oxlint `1.96.0` (`oxlint_v1.96.0` tag):

- **Rust** (`crates/oxc_linter/src/disable_directives.rs`):
  - lines 731–786 (`DirectiveKind::DisableLine`): computes `start` from the preceding newline to `comment_span.start` and adds the disabled interval without checking whether the comment spans multiple lines
- **JS** (`apps/oxlint/src-js/plugins/directives.ts`, bundled at `oxlint@1.96.0/dist/lint.js`):
  - lines 3827–3834:
    ```js
    if (type === "disable-line" && comment.loc.start.line !== comment.loc.end.line) {
      problems.push({
        ruleId: null,
        message: `${label} comment should not span multiple lines.`,
        loc: comment.loc,
      });
      continue;
    }
    ```

## Reproduction

Oxlint 1.96.0, Node 24.21.0, macOS. Files in one directory:

`plugin.mjs`

```js
export default {
  meta: { name: "repro" },
  rules: {
    "inspect-directives": {
      create(context) {
        const { directives, problems } = context.sourceCode.getDisableDirectives();
        context.report({
          loc: { line: 1, column: 0 },
          message: `directives=${directives.length} problems=${problems.length}`,
        });
        return {};
      },
    },
    "ban-foo": {
      create(context) {
        return {
          Identifier(node) {
            if (node.name === "foo") context.report({ node, message: "foo is banned" });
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
  "rules": {
    "repro/inspect-directives": "error",
    "repro/ban-foo": "error"
  }
}
```

`multiline.js`

```js
export const x = foo; /* oxlint-disable-line repro/ban-foo
 */
```

```console
$ oxlint -f unix multiline.js
multiline.js:1:1: directives=0 problems=1 [Error/repro(inspect-directives)]

1 problem
```

`repro/ban-foo` on line 1 was suppressed by the multi-line block comment, while `sourceCode.getDisableDirectives()` returned `directives=0` (putting the comment in `problems` only).

## Expected

Like ESLint, a multi-line `disable-line` comment should not suppress diagnostics in Rust—it should be ignored as a disable directive and reported as an error ("`*-disable-line` comment should not span multiple lines"). At minimum, Rust's `DisableDirectives` and JS's `sourceCode.getDisableDirectives().directives` must apply the exact same set of directives so JS plugins auditing disable comments cannot be bypassed.

## Notes

- Workaround used by od-harness: pre-scan `sourceCode.getAllComments()` in `src/eslint-comments/wrapper.ts` and throw an unsuppressible error whenever a `disable-line` comment spans multiple lines (`comment.loc.start.line !== comment.loc.end.line`).
