# CLI diagnostics

`lint-scope`, `size`, `ratchet`, `clones`, `unused`, [`comments`](comments.md), `agents docs`, `agents size`, and [`verify`](verify.md) accept `--format text|json|github`.

| Format           | Output                                                                                                                |
| ---------------- | --------------------------------------------------------------------------------------------------------------------- |
| `text` (default) | Prints the usual gate summary and details. When `GITHUB_ACTIONS=true`, it also prints file annotations to stderr.     |
| `json`           | Prints one `DiagnosticReport` object on stdout, including in GitHub Actions.                                          |
| `github`         | Prints `::error` or `::notice` annotations on stderr and a short gate status. This format also works outside Actions. |

Exit code 0 means the check passed, was skipped or emitted only advisory notices. Exit code 1 means the check reported blocking findings. Exit code 2 reports a usage or environment error on stderr and normally produces no JSON report.

With `verify --ci --advisory` or `verify --ci --result-file <path>`, exit 2 still prints a version 1 JSON result on stdout and reports an `unverified` verdict on stderr. See [CI verdicts and advisory mode](verify.md#ci-verdicts-and-advisory-mode).

For other invocations, usage errors print a one-line diagnostic followed by “Run `od-harness --help` for usage.” on stderr. Run `od-harness --help` or invoke `od-harness` with no arguments to see the full help.

## JSON report

`ok` and `diagnostics` are always present. A passing or skipped check has `ok: true`. Its `diagnostics` array is empty or contains advisory diagnostics with `severity: "notice"`. A report can also include a `summary` string and a `notes` array of strings.

Every diagnostic has a repository-relative `file` (empty for repository-wide diagnostics), a one-based `line`, a `kind` identifier, and a human-readable `message`. The line defaults to 1 when the check has no more precise location. Optional `rule`, `fix`, `exemption`, and `docs` fields are omitted when unavailable. Use the command and `kind` to group findings. `rule`, when present, identifies the underlying lint rule.

For example, `od-harness size --format json` can produce this report:

```json
{
  "ok": false,
  "diagnostics": [
    {
      "file": "src/editor.ts",
      "line": 801,
      "kind": "size-limit",
      "message": "805 lines, over the 800-line budget.",
      "fix": "Move code into smaller modules. Keep this file at or below 800 lines.",
      "docs": "https://github.com/nexu-io/od-harness/blob/main/docs/size.md"
    }
  ],
  "summary": "1 files checked"
}
```

`agents docs --json` and `agents size --json` print the legacy findings array. Use `--format json` for the shared report object. The `--json` and `--format` flags are mutually exclusive.

## Use the reporter in repository scripts

Import `reportDiagnostic` from `@opendesignai/harness/report`. The subpath also exports the TypeScript types `Diagnostic`, `DiagnosticReport`, `VerifyReport` and `VerifyCheck`.

```js
import { reportDiagnostic } from "@opendesignai/harness/report";

reportDiagnostic({
  file: "src/editor.ts",
  line: 42,
  kind: "missing-entry",
  message: "The editor is missing from the registry.",
  fix: "Register it in src/registry.ts.",
});
```

Supply `file`, `kind`, and `message`. The `kind` and `rule` fields appear only in JSON output, where consumers can use them to group findings. `reportDiagnostic` writes the file and `Violation / Fix / Exemption / Docs` text to stderr and adds an escaped annotation in GitHub Actions. Set `severity: "notice"` to print `Notice` and emit a `::notice` annotation. Empty `fix`, `exemption`, and `docs` strings are treated as omitted.

Annotations use line 1 if `line` is omitted or is anything other than a positive integer. Pass `{ format: "github" }` as the second argument to emit just the annotation in any environment. The caller controls the script's exit code.
