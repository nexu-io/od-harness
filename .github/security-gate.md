# Repository security gate

[Security Gate](workflows/security-gate.yml) runs on pull requests targeting `main` or a single-level `release/*` branch and pushes to `main`. It does not run on `merge_group` or release tags. It adds no steps to the reusable consumer workflow. G1, G2 and G4 are steps of one job, `security-gate`, which runs all of them even after one fails. G3 runs inside `harness-gates / harness-gates`.

## What runs automatically

| Gate                                      | Pull requests                                                                                                                              | Pushes to main                                                                      |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| G1 · Secret Scan                          | Gitleaks scans the candidate commits from the event base SHA (exclusive) to the PR head SHA (inclusive), with redaction and default rules. | Scan all fetched history.                                                           |
| G2 · Semgrep Security Rules               | Run positive and negative JS/TS fixtures, then scan `src` and `test` with the same pinned engine.                                          | Same checks.                                                                        |
| G3 · Security Contract & Regression Tests | Check workflow permissions, references, scan behavior, ownership and reviewer environment isolation, as part of `pnpm check` in `ci.yml`.  | Same tests.                                                                         |
| G4 · Supply Chain & IaC Gate              | Compare the merge candidate with the event base. Fail on new high or critical findings and on scan failures.                               | A main report lists all current findings instead. Tool failures still fail the job. |

G2 checks direct vm imports and calls that explicitly enable a shell or forward the full environment through spawn or execFile options in the CLI and hooks. Only the generated launcher test can import vm to exercise trusted repository code. Reviewers must still check aliases, indirect options, implicit environment inheritance and generated code.

G4 runs `pnpm list --recursive --prod --lockfile-only --depth Infinity --json` on each committed tree independently. It puts the distinct package versions from each side in a temporary lockfile. This preserves changes to transitive dependencies even when their parent version stays the same. A single `pnpm audit --prod --audit-level=high --json` evaluates both graphs against the same advisories. The dedicated package manager document is outside this production comparison. Each advisory, package and affected version identifies a finding. Existing findings appear in the log. Missing root dependency evidence, unresolved packages and mismatched or empty audit counts fail the job.

Trivy scans configuration only. One invocation checks both trees and a Dockerfile control that must trigger DS-0002. No applicable repository files is reported as N/A. Configuration findings are compared by rule, relative file and resource when available. Scan failures get at most three attempts. The repository owner triages existing findings from the main report and decides on any release impact.

## Review and author guidance

- **G5**. [CODEOWNERS](CODEOWNERS) identifies sensitive paths. Before merging changes to these paths, the code owner can use the [security review prompt](../.security/ai-security-prompt.md) to examine the diff and direct callers. This is a manual review aid. The workflow does not invoke a model. Inspect changes to the gate and its tests together because the PR supplies both.
- **G6**. The [author guidelines](../AGENTS.md#security-coding-redlines) apply to contributors and agents. Fix L0 issues such as exposed secrets and failing isolation tests. They cannot be waived. Never disable checks inline or edit a baseline to pass.

A failed job and a required status check have different effects. The current main rules require `harness-gates / harness-gates`, which runs the G3 tests via `pnpm check`. The `security-gate` job is not required. Changing required checks is a separate owner decision. Address merge queue coverage first.

## Local verification

Run with the repository Node and pnpm versions, installed dependencies and the workflow's Trivy version. The scan uses committed trees.

```sh
pnpm exec vitest run test/security/
node scripts/security-scan.ts compare "$(git rev-parse origin/main)"
node scripts/security-scan.ts report
```
