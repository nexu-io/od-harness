# 0009: Require runtime evidence for selected changes before Stop

Status: Proposed

## Context

A passing typecheck can coexist with a blank shell page. A passing unit test can coexist with a broken HTTP route. Asking a writer to take a screenshot or save a response leaves the reviewer to determine whether the capture covers the last edit. Only the consumer knows how to start its application, select a route and judge a meaningful result.

## Decision

Owners can add rules to `.harness/config.json`. Each matching rule requires one file. For example, the following configuration requests a screenshot for shell changes.

```json
{
  "hooks": { "stopCommand": ["pnpm", "exec", "od-harness", "verify", "--quick"] },
  "verify": {
    "evidence": [
      {
        "id": "shell.png",
        "kind": "screenshot",
        "paths": ["apps/shell/src/**", "apps/shell/index.html"],
        "run": "node scripts/capture-shell.mjs",
        "ci": false
      }
    ]
  }
}
```

Stop checks receipts. It asks the writer to run `od-harness verify --quick --evidence` and attach the files. Explicit collection keeps browser startup and service requests outside the hook deadline. The repository supplies each producer and writes to a fresh `OD_HARNESS_EVIDENCE_FILE`. Its exit code asserts the semantic result. The harness checks file integrity and change identity. It supplies no browser, sends no artifacts to a service and cannot confirm that the writer attached them. See [the producer contract](../verify.md#runtime-evidence).

## Receipt and lifetime

The private [hook state directory](../hooks.md#runtime-and-configuration) holds `evidence-<key>.json` and `evidence-<key>-<id>`. The key is SHA-256 of the JSON pair of canonical worktree root and rule ID. Keeping both files outside the checkout avoids changing the fingerprint. A successful capture replaces the previous file for that key. Receipt replacement uses a private temporary file and atomic rename. The following example abbreviates hashes and version.

```json
{
  "schema": 1,
  "version": "<harness version>",
  "base": "<resolved commit>",
  "fingerprint": "<change SHA-256>",
  "ruleHash": "<normalized rule SHA-256>",
  "id": "shell.png",
  "kind": "screenshot",
  "status": "passed",
  "completedAt": 1800000000000,
  "artifactHash": "<file stamp SHA-256>"
}
```

- Capture compares the [verification fingerprint](../verify.md#local-verification-receipts) before and after the producer. It covers the base, full worktree and index diffs, and unignored untracked paths and contents. A change during collection fails the check. Later edits anywhere invalidate reuse.
- Stop checks schema, harness version, base, fingerprint, rule identity and definition. It rehashes the nonempty regular file including its mode. Completion time is Unix milliseconds. Future timestamps and receipts at least one hour old are invalid. Expiry limits reuse. Files remain until replaced or temporary storage is cleaned.
- A failed attempt records `failed` or `unavailable` without an artifact hash. A matching `unavailable` record allows Stop with a visible `NOT VERIFIED` warning for five minutes. Explicit verification still reports an error. Ordinary failures, missing files and malformed receipts require another capture.
- Processes running as the same user can replace these files. CI remains the sole merge gate. A rule with `ci: true` runs afresh in `verify --ci` on matching paths and discards its temporary output. CI neither consumes nor publishes local receipts.

## Stop order and budget

A dirty session checks protected files and the configured command first. Stop defers the evidence portion of a nested local verify to the hook, so a missing capture cannot become a cached static failure. A cached success or reusable verification receipt still goes through the evidence check. Owners can also configure evidence alone. No matching path adds no requirement.

Claude Code and Codex receive `block` with a reason. Claude Code also checks eligible linked worktrees and can read receipts from its trusted sandbox temporary directories. Antigravity receives `continue` only when fully idle after `NO_TOOL_CALL`. Its warnings go to stderr. All missing captures share one response and the existing two blocks per round across checks and worktrees. At exhaustion Stop allows completion with `NOT VERIFIED`. Unavailable producers consume no further blocks.

[ADR 0008](0008-independent-review.md) still requires a passing configured command. Pending evidence that blocks Stop leaves the independent review attempt available for the continuation. An evidence warning allows review to proceed. The reviewer receives its usual selected source diff only.
