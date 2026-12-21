# Test masking hints

Review new skips and relaxed limits against a Git commit. The report is opt-in and read-only. It never reruns tests, changes verification status or creates a baseline.

```sh
od-harness masking --base origin/main
OD_HARNESS_MASKING=1 od-harness verify
```

The standalone command uses the supplied commit directly. Text verify uses its resolved base. JSON and GitHub annotation formats stay unchanged. In the reusable workflow set `masking: true` to append the advisory to the job summary with the event base. The default is false. Use a matching installed CLI. The optional report runs separately from the gates, even when a gate failed.

The report gives the total and the first three changes in path order. Review each change and put a comment such as `// reason: blocked by issue 42 until Windows supports this fixture` immediately above the declaration or option. Use `# reason: ...` in YAML. A reason does not hide a finding. The report checks for a nonempty marker only. It prints fixed descriptions, simple relative paths, locations and numeric limits. It omits test titles, expressions, reasons, command lines and captured output.

When the reusable workflow runs with `masking: true`, it keeps the Markdown summary and also writes one log line prefixed `OD_HARNESS_MASKING `. The remainder is one JSON object with `label`, `state` (`none`, `reported` or `unavailable`) and `text`. The text contains the same advisory that appears in the summary, with JSON escaping, so `gh run view --log` can parse it without reading the Step Summary.

## Comparison

- The scanner reads tracked changes and non-ignored untracked files under the working directory. It parses JavaScript and TypeScript tests (test/spec suffixes and test, tests, **tests** and e2e directories), Vitest, Vite and Playwright configuration and GitHub workflow YAML. It does not load configuration as executable code.
- It compares skip, todo and skipIf calls on it, test, describe and suite by enclosing titles and multiplicity. It also checks skip and todo test options. A changed skipIf expression needs review. Git renames carry declarations forward. A single identical skip removed and added within one directory can follow a suite split.
- It compares numeric test timeouts and retry counts (including retry.count), Vitest testTimeout, hookTimeout and retry, and Playwright timeout and retries. A zero test timeout disables the limit. A new test with its own timeout has no previous duration to compare. Changing an existing test between explicit and inherited limits prompts review.
- Workflow timeout-minutes is compared by job key and step ID, name or position. Removing an explicit limit from a surviving job or step prompts review. A new job or step has no previous limit.

## Limits

A prompt to review a changed expression or inherited value does not establish that the limit grew. Names and conditions are matched statically. Aliased test functions, wrappers, computed options, configuration inheritance and YAML aliases can hide changes. Reused titles, renamed tests, unnamed step reordering and changed job responsibilities can need manual review. Files that cannot be read or parsed, symlinks and working files over 2 MB count as unavailable. A missing comparison commit produces a notice. Findings and unavailable inputs leave the advisory exit status at zero.
