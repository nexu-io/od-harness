# Actions history and known issues

All entry points are opt-in. Run `od-harness history` locally with GitHub CLI signed in to github.com. Set `OD_HARNESS_HISTORY=1` to include the same read-only report in text verify. JSON and verification status stay unchanged. Use `od-harness history --known-only` to check the list offline.

## CI summary

Run the following step after installing the CLI in a trusted job. Give that job `actions: read` and only the other permissions it needs (such as `contents: read` for checkout). Use the runner's GitHub CLI. Do not run untrusted PR code in a privileged workflow.

```yaml
- name: Review test and CI history
  if: always()
  continue-on-error: true
  env:
    GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
  run: |
    if hints=$(node_modules/.bin/od-harness history 2>/dev/null) && [ -n "$hints" ]; then
      printf '~~~text\n%s\n~~~\n\n' "$hints" >> "$GITHUB_STEP_SUMMARY"
    fi
```

The reusable gates workflow has only contents read access. Its optional `known-issues: true` appends the offline list report without granting Actions access to any caller. The history step above includes the list too. Enable one summary per job.

## Evidence

The CLI requests the latest 100 completed main pushes and 100 completed pull request runs, then inspects up to four main runs and four PR reruns, at most the last three attempts each. It reads at most 100 jobs and 100 artifacts per request. A 30-second budget, missing prerequisites, failed requests or truncated pages can leave the history incomplete. The CLI never fetches logs, retries jobs, changes GitHub state, modifies the checkout or changes the perf baseline.

Within a run, match jobs by unique name, validating the attempt, run and commit. Duplicate names remain visible as per-attempt failure evidence, but are never paired across attempts because the Actions API does not provide a stable identity for them. A failed job followed by success is a job recovery when the attempts have the same head SHA and the job name is unique within each attempt. Pushes on the default branch also retain recovery evidence across commits. Pull request attempts with different head SHAs are treated as ordinary iteration and do not produce a recovery notice. The report prints the Actions job name, with percent-encoded line breaks, percent signs and workflow-command markers, and includes its job ID and URL when GitHub did not provide a name. A passing job says nothing about an individual assertion. The first failed or timed-out step by number gives a tentative category based on explicit labels such as typecheck, test fixture setup, Set up Node and external service health check. Generic failures stay unknown. Cancelled and skipped jobs do not establish success.

Case detection needs existing evidence. A producer can upload one ZIP artifact named `od-harness-cases-<run_attempt>` per attempt containing only `cases.json` at its root. Match the run's Actions head SHA and attempt number. Include project, platform, matrix, concurrency and selection in the profile. Use stable opaque case IDs including parameters and repository-relative paths. Never include command lines or output. This report records one failure and one test that passed on retry.

```json
{
  "sha": "0123456789012345678901234567890123456789",
  "attempt": 1,
  "profile": "linux-node24-api-full-4",
  "cases": [
    { "file": "test/api.test.ts", "id": "abc123", "status": "failed" },
    { "file": "test/ui.test.ts", "id": "def456", "outcomes": ["failed", "passed"] }
  ]
}
```

Only an explicit pass and failure for the same case in the same run and profile count. Repeated IDs within an attempt get a file-level ambiguity hint. Supply one outcomes array for actual retries. A retry count alone is insufficient. Missing artifacts leave job evidence only. Reading the artifact requires `unzip`. The CLI caps the ZIP at 2 MB and the JSON at 8 MB, reads only the named member to memory and removes the temporary archive.

## Known issues and hooks

Keep the optional list in `.harness/known-issues.json` and edit it by PR. Use the 24-character fingerprint, path and category from a report. The supported kinds are flaky, ambiguous, code, test, environment, external and unknown.

```json
[
  {
    "fingerprint": "0123456789abcdef01234567",
    "kind": "flaky",
    "file": "test/ui.test.ts",
    "issue": "https://github.com/example/project/issues/42",
    "owner": "ui-team",
    "expires": "2027-01-31"
  }
]
```

Expiry includes the given UTC date. Invalid, expired and duplicate entries produce hints. The summary shows up to three items, starting with list warnings, then observed findings (changed files first in verify), then other known issues. Known findings remain visible. The list never excludes a test or changes a merge decision.

Enable `hooks.history: true` in `.harness/config.json` for edit and Stop reminders. Local history reports cache up to 100 fingerprints, categories and paths in private temporary worktree state for 24 hours. Hooks match changed files against this cache and the list, once per session and fingerprint. They render fixed suggestions without network requests or test runs. No job names, step names, test titles, command text, raw diagnostic output, owners or issue text appear in hints.
