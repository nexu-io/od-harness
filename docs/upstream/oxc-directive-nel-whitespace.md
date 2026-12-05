# Draft issue for oxc-project/oxc: JS plugins, `getDisableDirectives()` misses U+0085 (NEL) whitespace that Rust applies

Status: draft, not filed. od-harness works around it in `src/eslint-comments/wrapper.ts`. Remove the U+0085 check once a fixed Oxlint version is pinned.

---

**Title:** `linter/plugins`: `sourceCode.getDisableDirectives()` uses JS `\s` (missing U+0085 NEL) while Rust's `disable_directives` uses `char::is_whitespace`, allowing directive-auditing JS plugins to be bypassed

## Summary

Oxlint's Rust directive parser (`DisableDirectives`) and its JS plugin runtime (`sourceCode.getDisableDirectives()`) disagree on which characters count as whitespace:

- Rust uses `char::is_whitespace` (`White_Space` Unicode property), which **includes** U+0085 (NEL, Next Line).
- JS uses `\s` and `String.prototype.trim()`, which **excludes** U+0085 (ECMAScript `WhiteSpace` + `LineTerminator` does not include NEL).

When a disable comment uses U+0085 before the directive keyword, between the directive keyword and the rule name, or between rule names, Rust parses and applies the disable directive—suppressing diagnostics—while `sourceCode.getDisableDirectives()` returns `directives: []`. Any JS plugin that inspects disable comments through `getDisableDirectives()` (such as `@eslint-community/eslint-plugin-eslint-comments`'s `no-restricted-disable`) never sees the directive. If `eslint(no-irregular-whitespace)` is disabled on the previous line or at the top of the file, protected rules can be silently bypassed with exit code 0.

## Source locations

Oxlint `1.96.0` (`oxlint_v1.96.0` tag):

- **Rust** (`crates/oxc_linter/src/disable_directives.rs`):
  - line 610: `let text = text_source.trim_start();` (`str::trim_start` strips `char::is_whitespace`, including U+0085)
  - lines 893–895 (`match_directive` / `is_directive_end`): `text.is_empty() || text.starts_with(char::is_whitespace)`
  - lines 958, 966 (`collect_rule_names`): `char::is_whitespace` used to split rule names and detect `-` description separators
- **JS** (`apps/oxlint/src-js/plugins/directives.ts`, bundled at `oxlint@1.96.0/dist/lint.js`):
  - line 3820: `const LABEL_PATTERN = /^\s*((?:eslint|oxlint)-(disable(?:(?:-next)?-line)?|enable))(?:\s|$)/u`
  - line 3824: `directivePart = (...).trim()`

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

`nel.js` (where `<U+0085>` is the literal U+0085 byte sequence `0xC2 0x85`):

```js
// oxlint-disable-next-line<U+0085>repro/ban-foo
export const x = foo;
```

```console
$ oxlint -f unix nel.js
nel.js:1:1: directives=0 problems=0 [Error/repro(inspect-directives)]

1 problem
```

`repro/ban-foo` on line 2 was suppressed by the directive, yet `sourceCode.getDisableDirectives()` reported `directives=0` and `problems=0`.

## Expected

Rust's `DisableDirectives` and JS's `sourceCode.getDisableDirectives()` should agree on whitespace for every comment: either Rust restricts directive whitespace to ECMAScript `\s` (matching ESLint, which does not treat U+0085 as whitespace), or `src-js/plugins/directives.ts` matches Rust's `\p{White_Space}` (and does not accept U+FEFF if Rust rejects it). Matching ECMAScript whitespace on the Rust side also aligns Oxlint with ESLint.

## Notes

- Workaround used by od-harness: pre-scan `sourceCode.getAllComments()` in `src/eslint-comments/wrapper.ts` using `\p{White_Space}` and throw an unsuppressible error when any directive comment contains U+0085.
