# od-harness hooks

Pure stateless hook policy engine, zero-dependency POSIX shell analyzer, three-agent payload adapters, and fail-closed / fail-open runner (`src/hook/**`, A4-1a).

CI (`harness-gates`) remains the sole merge gate. Agent-side hooks provide immediate feedback and stop commands that CI cannot undo: bypassing git hooks, pushing to integration branches, publishing packages, rewriting baselines, or destroying local work.

> **Prerequisite for Claude Code:** Always start Claude Code from the **repository root**. Claude Code reads committed `.claude/settings.json` only from the session's primary startup directory; when started inside a subdirectory, committed hooks and `permissions.deny` do not load at all (verified on Claude Code 2.1.332 in live probe G2). `od-harness` does not generate `.claude/settings.local.json` (`--local` is not implemented).

**Antigravity workspace.** In agy 1.5.31 and later, conversations without an attached
workspace run shell commands and hooks in an isolated `scratch/` directory. Project hooks
may never load there. If a launcher runs there and cannot resolve the package, the same
exception that allows installation in a fresh clone applies. The tool call is allowed
with `od-harness is not installed. Hooks are inactive.` Treat the session as unprotected.
Attach the intended workspace, install locked dependencies at the project root with
`npm ci` or `pnpm install --frozen-lockfile`, then run `od-harness doctor` there.
Avoid installing a temporary copy in `scratch/`. Doctor checks the current project
and cannot confirm that a particular conversation ran its hooks.

## Runtime and configuration

Import `hookCommand(agent, event)` from `@opendesignai/harness/hook` to build a command
handler for Claude Code (`cc`), Codex (`codex`), or Antigravity (`agy`). Use `pre-bash`
for shell calls, `pre-edit` for edits, `post-tool` for both, and `session-start` and
`stop` for their respective events. Antigravity can also use `pre-invocation` to
deliver feedback when a post-tool payload omits the original result. Claude Code
uses an argv-based command. Codex and Antigravity use a shell command that starts Node.
Claude Code and Codex set `onFailure: "block"` only on pre-tool events. The launcher permits dependency
installation in a fresh clone and reports load failures separately: exit 2 on Claude Code
and Codex, and an explicit deny decision on Antigravity, whose 1.5.25 release lets a failed
pre-tool hook through unless it prints `{"decision":"deny"}` and exits 0.

| Event                  | Claude Code timeout / internal deadline | Codex and Antigravity timeout / internal deadline |
| ---------------------- | --------------------------------------- | ------------------------------------------------- |
| `pre-bash`, `pre-edit` | 5 s / 4 s                               | 10 s / 8 s                                        |
| `stop`                 | 180 s / 170 s                           | 180 s / 170 s                                     |

**Upgrading Codex hooks.** Run `od-harness init` and commit the updated `.codex/hooks.json`.
Codex 0.173 and later include `onFailure` in the hook trust hash alongside `timeout`.
Adding it changes the hash of the single `PreToolUse` entry for `Bash` and `apply_patch`,
even though the command text stays the same. In each checkout, open `/hooks` in Codex,
review and trust the changed entry, then run `od-harness doctor` to confirm it is active.
Codex silently skips untrusted hooks.

The runtime reads `.harness/config.json` at the resolved repository root.

```json
{
  "hooks": {
    "integrationBranches": ["pilot/mfe"],
    "gateFiles": ["scripts/check-*.mjs"],
    "denyFiles": [".harness/generated/**"],
    "stopCommand": ["pnpm", "exec", "od-harness", "verify", "--quick"]
  },
  "verify": {
    "base": "origin/main"
  }
}
```

At SessionStart, a pnpm catalog declaration triggers a version check. The hook
warns without blocking if it cannot read the workspace file, the YAML or catalog
structure is invalid, or the version is blank or not a string. Missing workspace
files and absent catalog entries still skip the comparison quietly.

### Advisory mode

Set `hooks.mode` in `.harness/config.json` to keep immediate feedback while adopting checks.

```json
{
  "hooks": {
    "mode": "advisory",
    "stopCommand": ["pnpm", "exec", "od-harness", "verify", "--quick"]
  }
}
```

Install with `od-harness init` as usual. Switching modes requires no regeneration or new
Codex trust. Both `init` and `init --check` validate the value. Omit it or set `"enforce"`
for the default behavior described throughout this page. Claude Code uses the startup
project's mode for linked worktrees, including Stop.

#### Changed to notices

Only these local PreToolUse findings and Stop decisions change:

- `git commit --no-verify` and `-n` skip Git hooks for one local commit without changing the harness or publishing anything.
- Attribution in readable local commit messages and Git notes is a writing issue that can be corrected before a push.
- Stop reports failed checks, unavailable verification, missing evidence, unexpected protected changes and independent review findings without another turn because CI still gates the merge.

PreToolUse names the rule and quotes its default policy. Claude Code and Codex receive
`systemMessage` and `additionalContext` with no permission override. Antigravity receives
`decision: "allow"` with a reason. PostToolUse retains single-file lint and snapshot feedback.

Stop spends no blocks. Claude Code and Codex receive `systemMessage`. Antigravity receives
`{}` with the warning on stderr. A successful receipt reuse is silent. Missing evidence
keeps the worktree marked `NOT VERIFIED` even when a check also reports findings.

#### Always keep the default decision

Every other PreToolUse rule keeps its [matrix decision](#complete-rule-matrix), including
agent-specific prompts and denials. In particular:

- G-class edits, including `.claude/settings*.json` and `.harness/config.json`, can disable hooks or change policy for the next call.
- D-class edits, protected shell writes and baseline changes can remove checks or hide findings.
- Dependency changes and harness removal can replace the tools that run the checks.
- `od-harness init` and `agents sync` can rewrite trusted settings or managed instructions.
- Git configuration, repository redirects and other local hook bypasses can change which checks apply or skip them across multiple commits.
- `git push --no-verify` skips the last local check before publishing to a remote.
- Force pushes, pilot and protected branches, bulk pushes and unresolved targets can affect shared history.
- PR merges, automatic merges and approvals change the state of a shared review.
- GitHub API writes, bypass flags and PR attribution findings concern actions that can change remote state.
- Workflow runs and reruns can start CI, releases or deployments.
- Package publication, release tags and Kubernetes writes can affect live consumers.
- Secret exposure and destructive operations can cause loss before CI starts.
- Unreadable messages, opaque commands, interpreter pipelines and hook errors prevent reliable inspection.

For example, a G-class edit or a force push still prompts on Claude Code and gives a
notice on Codex and Antigravity. Merges and workflow runs still prompt on Claude Code,
give a notice on Codex and deny on Antigravity. All three deny `git push --no-verify`.
Native permissions, Codex rules, the OS sandbox and CI are independent of this setting.

### Stop command

`hooks.stopCommand` is optional. It runs as an executable and argv from the repository
root. Prefer a quick verify command as above: it scopes the checks to the change
([verify](verify.md)), and Stop can reuse a receipt from the agent's own passing
`od-harness verify` instead of rerunning
([Reusing a local verification](#reusing-a-local-verification)). A composite script such as
`pnpm run check` cannot use a receipt, so it reruns the whole chain whenever Stop checks
the change. On Windows, Stop resolves commands using `PATH` and `PATHEXT`, starts `.exe` and
`.com` files directly, and runs `.cmd` and `.bat` shims such as `pnpm` through `cmd.exe`.
Stop quotes each batch argument and rejects batch paths or arguments containing double
quotes, `%`, `!`, or control characters. If you need those arguments, invoke a native
executable such as `node` with the script path.
Use exit 0 for success, exit 1 for findings, and exit 2 for an environment error.

If Stop lacks a session ID, it warns that it could not verify the change and skips the
check. Antigravity can request another turn only when `fullyIdle` is true and
`terminationReason` is `NO_TOOL_CALL`. Busy events and known alternative endings such as
user cancellation skip the check quietly. Missing or malformed fields and unknown idle
endings produce a stderr warning once per identified session without using a Stop block.

Stop runs the command after a session changes tracked or untracked files,
including changes the session committed. It compares with the merge base of
`OD_HARNESS_BASE`, `verify.base`, or `origin/main`, in that order. Hook continuation
flags and a saved fingerprint prevent repeated blocks for the same findings.
For a dirty session with a configured Stop check, an unresolved base, missing common
ancestor, or a command that cannot complete verification shares the limit of two
Stop blocks per round with check findings. Antigravity receives `continue` with
the reason on each block. Once the limit is reached, Stop allows completion with
a `NOT VERIFIED:` warning and records the status for the worktree. Later Stop
calls retry the check until it can reach a result. Local `od-harness verify`
reports the saved warning on stderr and runs its own checks with the usual exit
codes. The warning clears when Stop reaches a result or finds no changes.
If a successful command changes the worktree fingerprint, Stop discards that
result and rechecks on the next Stop. This uses the same two-block limit.
Advisory mode reports `NOT VERIFIED:` immediately if the fingerprint changes,
unless the command restored the base and left no changes to verify. A tool edit
that arrives while the check runs reports `NOT VERIFIED:` without using a block;
the next Stop checks it.
In a remote-free sandbox, set `OD_HARNESS_BASE` to the initial snapshot SHA
before starting the agent.
Stop keeps a combined 64 KiB tail of the check's stdout and stderr for feedback.

Claude Code resolves policy from `CLAUDE_PROJECT_DIR` and uses both sets of policy
patterns in a linked worktree. Codex uses the Git root of the payload's working
directory. Antigravity prefers the parent of the hook's `.agents` directory and
warns when it differs from the session's Git root. Static edit targets and shell
writes also check symlink destinations.

Claude Code denies a tool call if Git cannot resolve a registered worktree,
including when a missing `.git` pointer makes Git report the enclosing checkout.
Bare repositories and Git metadata directories still use the launch policy.
A shell call that ends in a different directory keeps the original worktrees'
snapshots. If a linked worktree cannot be checked, Stop warns, records the
dirty worktree as unverified and retries after recovery. Other worktrees can
still block completion. Stop skips worktrees Git has pruned.
For all three agents, a missing `.harness/config.json` that Git lists in the index
or `HEAD` blocks PreToolUse and produces a Stop warning. Ask a maintainer to
restore the file. Projects without a tracked configuration can still omit it.

If PostToolUse is missing, incomplete or too large, Stop compares outstanding
shell snapshots and edit target hashes for the same agent, session and verified
worktree. It checks protected files even without a Stop command. A missing Post
cannot authorize a baseline refresh. Unchanged files do not trigger a check.
Without a tool call ID, a successful standalone refresh or prune can authorize
only the exact suppression file contents and mode verified as a shrink at Post:
no entry appears or grows, and a rewrite without removals must be the canonical
file Oxlint writes. A standalone `od-harness baseline move` must keep every
entry's rules and only rename keys. Post reports a result that fails these checks,
as Stop does. With an ID, a prune or move is accepted by its call, and a result
that passes the same checks also advances the earlier snapshots.
Earlier shell snapshots in that worktree adopt the verified stamp only if all
calls completed and their stamps match the baseline before maintenance.
Stop still checks later writes. Consecutive ID-less reads with identical snapshots
share a single check. A successful edit Post schedules its targets for Stop and retires a unique matching snapshot if it
covers all original paths. Ambiguous calls remain pending until Stop. A Post
after an upgrade can still compare a legacy shell snapshot by ID or command,
but that match alone cannot authorize maintenance. The hook
keeps up to 64 pending calls per session for an hour. If a snapshot expires or
is evicted, Stop reports the verification gap and runs any configured check.
A failed read leaves the snapshot available for a retry.

After a shell call, the hook compares protected files against the pre-tool
snapshot. Git configuration snapshots compare security-sensitive settings such
as aliases, hooks, includes and push configuration. Ordinary updates to branch
tracking metadata pass without a warning. After an edit, the hook runs the
local Oxlint with the repository root `.oxlintrc.json` when present and uses the
bulk baseline and changed lines to identify excess diagnostics. Antigravity
appends diagnostics and a reminder for each applicable ancestor `AGENTS.md`
below the repository root, once per directory, to the original tool result.
Session state and decision logs share the private `os.tmpdir()/od-harness-<uid>`
directory on Unix. The temporary parent must be owned by the current user or
have the sticky bit set. If the parent is unsafe, pre-tool policy still runs and
skips saving the session snapshot and decision log. Set `TMPDIR` to a private
directory you own to restore writes.

Windows continues to use `os.tmpdir()/od-harness` with the permissions of the
user's temporary directory. After upgrading on Unix, sessions start with fresh
state and reports read from the new directory. You can leave the old
`os.tmpdir()/od-harness` directory in place or delete it if it belongs to you
and you no longer need its state or logs.

### Hook overhead

Every hook starts a Node process, so each tool call costs at least two process starts. On
Antigravity a pre-tool hook starts two: the supervisor and the hook it runs. A shell call also
reads the worktree status and the protected files before and after the command; that cost grows
with the number of files in the worktree. On the happy path no hook adds text to the model's
context: allows, clean edits and a passing Stop print nothing the model reads, apart from a
one-time `AGENTS.md` reminder per directory on Antigravity. The managed `AGENTS.md` block and the
two skill descriptions are the context a model receives on every request.

To measure these costs for a build, run `pnpm build` and then `pnpm overhead`. It creates a
fixture repository with `init` and `agents sync`, sends each agent the same hook events through
the installed hook commands, and prints the output bytes, the part the model reads, an estimated
token count (characters / 4) and the median wall time. `pnpm overhead --repo <dir>` times the
read-only Claude Code events against the root of an existing checkout without writing to it. It
loads the hook module directly, so the time is the part that grows with the repository, without
the launcher.

### Reusing a local verification

Stop can reuse a successful [verification receipt](verify.md#local-verification-receipts) from the same worktree when the change fingerprint, resolved base SHA and harness version match. A default run covers a quick Stop check. A quick run covers only quick Stop, and the receipt must include every check that Stop would run. Stop reports reuse with a one-line notice.

Eligible commands are `od-harness verify`, `pnpm exec od-harness verify` and `npx --no-install od-harness verify` with local verify options. `pnpm verify` and `pnpm run verify` are also eligible if the root `package.json` has a plain `od-harness verify` script with literal arguments and no `preverify` or `postverify` scripts. An unavailable or incompatible receipt leaves the configured check in place. `verify --ci` always runs independently of receipts. Receipts share the trust boundary of the hook session state: a process running as the same user can write them, so they only skip local work, and CI remains the merge gate.

### Runtime evidence

Set [`verify.evidence`](verify.md#runtime-evidence) to require local files such as screenshots or HTTP responses for selected paths. Stop checks each matching rule after a successful command, including on a cache hit. Rules also work without `hooks.stopCommand`. A local verify launched by Stop defers the evidence checks to the hook through `OD_HARNESS_STOP_CHECK=1`. Keep `--evidence` out of the Stop command.

When a receipt is missing, expired or invalid, run the following from the affected worktree and attach the files listed in the output after inspecting them for sensitive data.

```sh
pnpm exec od-harness verify --quick --evidence
```

If Stop cannot determine which changed paths match, it reports the unknown evidence scope with a `NOT VERIFIED` warning. This does not consume a block. The next Stop retries path matching even when it reuses a passing check. Run `od-harness verify --quick --evidence` manually to check the final change.

The hook never launches the producers itself. Claude Code and Codex receive `block`. A fully idle Antigravity session receives `continue`. All outstanding files share one request per Stop and the existing two-block budget with other checks. An unavailable producer or exhausted budget allows completion with a visible `NOT VERIFIED` warning. Report what could not be checked. Fix the setup and rerun collection to clear an unavailable result. [Decision and receipt format](decisions/0009-runtime-evidence.md)

### Watched files

A change that edits tests, test data or the configuration that decides whether checks pass can
make a failing change look green. Set `hooks.watchFiles` to have Stop list such files. The notice
is advisory: it never blocks, never changes the Stop decision and is shown once for each set of
files. Claude Code and Codex show it as a `systemMessage`, Antigravity on stderr. It is off by
default.

```json
{ "hooks": { "watchFiles": true } }
```

`true` watches `**/*.test.*`, `**/*.spec.*`, `**/__tests__/**`, `**/test/**`, `**/tests/**`,
`**/__snapshots__/**`, `**/*.snap`, `**/fixtures/**`, `**/testdata/**`, `**/golden/**`,
`.harness/**`, `.oxlintrc.json`, `oxlint-suppressions.json`, `**/vitest.config.*`,
`**/vitest.workspace.*`, `**/jest.config.*`, `**/playwright.config.*`, `**/tsconfig*.json`,
`knip.json` and `.github/workflows/**`. A list of path patterns replaces these defaults. Patterns
use `*`, `**` and `?`; braces, character classes and negation are rejected. Stop
compares the worktree with the merge base of the Stop base (`OD_HARNESS_BASE`, `verify.base` or
`origin/main`) and counts committed, uncommitted, untracked and deleted files, but only in a
repository the session changed. When the base cannot be resolved the notice is skipped.

### Independent contract review

To check whether a green change still violates a documented contract, enable the reviewer in the repository's `.harness/config.json`. Keep any other verify and hook settings.

```json
{
  "hooks": {
    "stopCommand": ["pnpm", "exec", "od-harness", "verify", "--quick"],
    "independentReview": true
  }
}
```

The default is off. Each opted-in host needs a Sonnet-capable `claude` on PATH with `--safe-mode` and `--system-prompt-file` support. Windows accepts both a native executable and an npm `claude.cmd` shim. The prompt is a private temporary file and only its relative path appears on the command line. [Claude CLI flags](https://code.claude.com/docs/en/cli-reference#system-prompt-flags)

All three writers send selected source hunks to this provider. The reviewer starts a fresh session with only the packaged review instructions and selected diff. Stop first requires a successful configured check or a matching verify receipt. It skips unchanged and documentation-only diffs.

The child inherits named variables for executable and profile lookup, temporary storage and locale. Claude API keys, OAuth access tokens, API and gateway routing, proxy settings and CA or mTLS configuration can pass through. Explicit cloud provider switches also enable their own endpoint and account settings. For AWS, use a configured profile, workload identity or a Bedrock-specific bearer token. General AWS access keys, unrelated service credentials and parent session variables stay in the parent. [Reviewer environment and variable references](decisions/0008-independent-review.md#reviewer-environment)

A finding gives the writer a path, line and correction. Claude Code and Codex receive `block`. An idle Antigravity session receives `continue`. One review can spend one of the two existing blocks per round. An unavailable review, exhausted budget or unresolved finding on continuation allows Stop with a `NOT VERIFIED` notice (stderr on Antigravity). A new risky edit in the same round can require manual review. The review uses at most 30 seconds inside the existing Stop deadline. [Selection, costs and limits](decisions/0008-independent-review.md)

## Local decision log

Each `pre-bash` and `pre-edit` decision adds one JSON line, including plain
allows. The event names the kind of call, so a Codex `apply_patch`, which
Codex sends to the `pre-bash` hook, is recorded as `pre-edit` like edits on
the other agents. Records contain the UTC time, agent, event, decision, rule ID, a
static reason, and SHA-256 hashes of the resolved repository root and the
shell command or edit target path. An edit target is hashed as its path
relative to the repository root, or as its resolved absolute path outside the
repository, so the same file has the same hash on every agent. A multi-file
edit hashes the JSON array of target paths in payload order. Unavailable inputs have null hashes. Runtime
failures that block the call use the `hook-error` rule ID. Notices issued by a
policy rule use that rule's ID.

By default the log keeps commands, raw paths, and file contents out of the
records. The reason is the rule's description because the message shown to the
agent can include input values. Set `OD_HARNESS_HOOK_LOG=full` to include the
first 2,000 characters of each shell command. Shell text may contain credentials
or inline file contents. Edit payloads and patches are excluded in both modes.
Set `OD_HARNESS_HOOK_LOG=0` to stop writing and pruning logs.

Logs are stored locally as `decisions-YYYY-MM-DD.jsonl` in the state directory.
New files are created with mode `0600`. Before appending, the hook checks that
the daily file would stay within 5 MiB. When creating the daily file, it also
tries to delete logs older than the latest 14 UTC days, including today.
Concurrent appends near the limit can exceed it by a few records. Logging is
best effort and leaves the hook decision unchanged if a record cannot be saved.

Run `od-harness hooks report [--days N] [--format text|json]` to summarize
the latest 1 to 14 UTC days, including today. `N` is a decimal integer. The
default is 14 days and text output. The report groups records by agent,
decision, and rule. Package script depth denials use `script-depth-deny` in
the log and in full-mode command samples. The report counts them under
`opaque-deny` in groups and rankings to keep totals comparable with older logs.
The ratios use all recorded decisions and the agent's
recorded decisions as denominators.
The rule ranking counts denials, requests for approval, and allows with a
notice. Run the report with `OD_HARNESS_HOOK_LOG=full` to display up to five
stored shell command samples from denials, approval requests, and allows with a
notice. Unsafe or unreadable state paths produce one line of guidance on
stderr and exit code 2. Decision counts measure recorded interventions.
Estimating a false-positive rate also requires identifying which interventions
were incorrect.

Each Stop that reports watched files ([Watched files](#watched-files)) adds one row
with rule ID `watched-files` and decision `allow-with-notice`. The report counts these
rows separately as `watchedFiles`, outside the decision totals and the intervention ranking.

Each independently triggered Stop review adds one row with rule ID
`independent-review`, verdict `reviewResult` (`clean`, `finding` or `unavailable`)
and the actual hook decision. It stores neither the diff nor the finding text in
the decision log. The report includes `independentReview.triggered` and
`independentReview.blocked`. Triggers include attempts that could not reach a
verdict. Replaying a notice on continuation adds no attempt.

## Three-agent capability and verification matrix

`test/hook-wiring/cross-agent.test.ts` sends one corpus of tool calls to all three agents in
their own payload shapes, through the installed hook commands. Each call must give every agent
the same rule, message text and decision log record. Only the decision may differ, and only where
the rule matrix below assigns the agents different decisions. Post-tool feedback and Stop are
compared the same way.

| Capability                    | Claude Code (`cc`, 2.1.332 — G2 verified)                                                                            | Antigravity (`agy`, 1.5.21 — G2 verified)                                                                                                                                                                                                                                                                                                                                                                                          | Codex (`codex`, 0.177.3 — pre-tool checks verified)                                                                                                                                                                    |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PreToolUse` shell tool       | `Bash` (`tool_input.command`)                                                                                        | `run_command` (`toolCall.args.CommandLine`)                                                                                                                                                                                                                                                                                                                                                                                        | `Bash` (`tool_input.command`) (verified)                                                                                                                                                                               |
| `PreToolUse` edit tools       | `Edit`, `Write`, `NotebookEdit`                                                                                      | `write_file`, `edit_file`                                                                                                                                                                                                                                                                                                                                                                                                          | `apply_patch` (`tool_input.command`) (verified)                                                                                                                                                                        |
| Compound command delivery     | Single full command string                                                                                           | Single full command string                                                                                                                                                                                                                                                                                                                                                                                                         | Single full command string _(per official docs)_                                                                                                                                                                       |
| `PreToolUse` allow output     | Empty stdout, exit 0                                                                                                 | Explicit `{"decision":"allow"}` (**never** `{}` — G2 proved `{}` denies with empty reason)                                                                                                                                                                                                                                                                                                                                         | Empty stdout, exit 0 (verified)                                                                                                                                                                                        |
| `PreToolUse` deny output      | `hookSpecificOutput.permissionDecision: "deny"`                                                                      | `{"decision":"deny","reason":"…"}`                                                                                                                                                                                                                                                                                                                                                                                                 | `hookSpecificOutput.permissionDecision: "deny"` (verified)                                                                                                                                                             |
| `PreToolUse` `ask` support    | Supported (`permissionDecision: "ask"`)                                                                              | **Not emitted.** G2 proved `ask`/`force_ask` auto-allow under `always-proceed` and `force_ask` aborts headless `request-review`. Rechecked on 1.5.27 in headless `-p`: `ask` on `run_command`, `write_file` and `edit_file` is still allowed, and `force_ask` (or `ask` on a tool without a permission resource, such as `search_web`) ends the whole turn with no output. Degraded per rule table (`deny` or `allow` + `reason`). | **Not emitted.** Official docs state `permissionDecision: "ask"` marks the hook failed and continues the tool call. Degraded per rule table (`deny` or `allow-with-notice` via `systemMessage` + `additionalContext`). |
| `PreToolUse` failure behavior | Default fail-open; `onFailure: "block"` blocks on crash/timeout (verified). Script wraps in `try/catch` → deny JSON. | Up to 1.5.24 the runtime failed closed on exit≠0, exception, timeout, bad JSON, or `{}`. **1.5.25 lets every execution error through** (exit≠0, missing binary, timeout, invalid JSON); only exit 0 with `{"decision":"deny"}` blocks. A supervisor process forwards the hook's output when it is one valid decision and prints deny for anything else, including stalls (8.5 s); the shell prints deny when Node.js cannot run.   | From 0.173, `onFailure: "block"` blocks failed starts and timeouts (verified on 0.177.3). 0.171 ignores it. Load errors exit 2 and block. Handler errors emit deny JSON.                                               |
| `Stop` loop-guard field       | `stop_hook_active` (verified)                                                                                        | `executionNum > 0` (**not** `continuationActive`, which G2 showed remains `false` on continuation)                                                                                                                                                                                                                                                                                                                                 | `stop_hook_active` _(per official docs; pending live verification)_                                                                                                                                                    |
| `Stop` block output           | `{"decision":"block","reason":"…"}`                                                                                  | `{"decision":"continue","reason":"…"}`                                                                                                                                                                                                                                                                                                                                                                                             | `{"decision":"block","reason":"…"}` _(per official docs)_                                                                                                                                                              |
| `PostToolUse` feedback        | `systemMessage` + `additionalContext`                                                                                | `overwriteResult` (G2 proved payload includes original `result`)                                                                                                                                                                                                                                                                                                                                                                   | `systemMessage` + `additionalContext` _(per official docs)_                                                                                                                                                            |
| Subdirectory startup          | `.claude/settings.json` **not loaded** (must start at repo root)                                                     | Loads root `.agents/hooks.json`; hook process cwd is `<repo>/.agents`                                                                                                                                                                                                                                                                                                                                                              | _Pending live verification_; `hooks/list` shows linked worktrees share primary checkout `.codex/hooks.json`                                                                                                            |

## Kubernetes writes

By default all three agents deny every kubectl and Helm write. To permit writes to
specific test contexts, add their exact case-sensitive names to `.harness/config.json`.
The default list is empty. A linked worktree and the project must agree.

```json
{ "hooks": { "kubeWriteContexts": ["team-test"] } }
```

Use `kubectl --context team-test apply -f app.yaml` or
`helm upgrade app ./chart --kube-context=team-test`. Supply exactly one literal
context. Variables, substitutions, glob expansion, alternate kubeconfig files,
server overrides and interactive or tunneled access such as `exec`,
`port-forward` and `proxy` cannot authorize a write. Keep the command self-contained
and use the default client configuration. Put the selector first and run writes
separately from shell expansions. The hook conservatively rejects writes with
expansions anywhere in the call, including literal dollar signs. It also rejects
external diff, editor, post-renderer and executable plugin overrides. The hook never reads kubeconfig, infers
the current context, runs a cluster client or validates the target behind a name.

Recognized reads such as `get -A`, `describe`, `logs`, `rollout status`,
`config current-context` and `helm list` need no context flag. Unrecognized
subcommands follow the write policy. Ambiguous arguments fail closed.

## Protected branches and tags

- **Integration branches (any push denied across all agents):**
  - Built-in: `main`, `master`, `release/*`, `cloud/main`.
  - Configurable: `hooks.integrationBranches`, which defaults to `["pilot/mfe"]`.
- **Other `pilot/*` branches (two-tier policy):**
  - Ordinary push (e.g. `git push origin pilot/b3-ts7`): `ask` on Claude Code, `allow-with-notice` on Codex and Antigravity. The generated Codex rules no longer add a `git push` `prompt` because Codex rejects that decision under `approval_policy=never`; the pre-bash hook still handles dangerous pushes.
  - Force push (`-f`, `--force`, `--force-with-lease`, `+refspec`) or deletion (`--delete`, `-d`, `:pilot/...`): `deny` across all three agents.
- **Release tags (`v*`):** Pushing or deleting `refs/tags/v*` or `v<digit>*`, and `git tag -f v*` / `git tag -d v*`, are `deny` across all three agents. Ordinary branches starting with `v` (e.g. `verify-fix`) are not treated as tags.

## Message attribution

All agents reject automated attribution in Git commits, Git notes and GitHub pull
request titles and bodies. The hook checks repeated and attached message flags,
message files, local PR templates, explicit trailers, and commit text reused by an
amendment or an amend/reword fixup. It reads local Git objects without fetching. Supply literal text, a
quoted here-document on standard input (`-F -`), or a readable local file up to
1 MiB prepared in a separate call. Unresolved message inputs are denied.
Reused commits and note blobs are read with `git cat-file --batch`. The object must
have the requested type (annotated tags are peeled unless the name contains `:`), and its
content must match the byte size Git declares, so a body cut short is denied. For reused
commits, Git must return a valid tree, parent references if present,
author and committer headers, and a blank line before the message. The message
itself can be empty.

Human credits and ordinary references to tools are allowed. To add team-specific
credit lines, set `hooks.attributionMarkers` to an array of case-insensitive literal
substrings in `.harness/config.json`. The defaults remain active. Text entered
later in an interactive editor or filled remotely is outside the pre-tool payload.

## Protected files

Paths are normalized (POSIX `/` and Windows `\` separators, `.` and `..` resolution, case-insensitive comparison on `darwin` and `win32`) against realpath-resolved `repoRoot` and `cwd` supplied by the caller.

PreToolUse requires a nonblank tool name and, for known tools, a nonblank command or target path.
Writes require string content. Edits require both strings in each replacement pair, including
legacy `MultiEdit` and Antigravity's single and `Edits` forms. Empty files and empty replacements
are valid. Claude Code's `NotebookEdit` accepts `notebook_path` or `file_path` and can omit
`new_source` for deletion. Codex rejects `NotebookEdit` on either Pre route because it has no
supported Codex edit target.

For Codex `apply_patch`, PreToolUse requires the patch in `tool_input.command`.
Only PostToolUse can fall back to `file_path`. The hook checks every file, including both ends of a move.
It follows Codex 0.177.4 in accepting indented file headers at the start and after
an addition or deletion. Inside an update, a leading space marks a context line.
PreToolUse denies the whole call if the native patch is incomplete or malformed.

### D-class (denied through every channel: shell and edit tools)

- Lint suppressions and the legacy size file remain protected from direct edits during migration. These paths are `oxlint-suppressions.json` and `.harness/size-baseline.json`.
- Generated agent configuration & skills: `.codex/hooks.json`, `.codex/rules/od-harness.rules`, `.agents/hooks.json`, `.agents/rules/od-*.md`, `.agents/skills/od-*/**`, `.claude/skills/od-*/**`
- Git internals: `.git/**` (and `.git`)
- Installed harness package: `node_modules/@opendesignai/harness/**` (and nested `**/node_modules/@opendesignai/harness/**`), plus the copy in pnpm's virtual store that the `node_modules/@opendesignai/harness` link points to: `node_modules/.pnpm/@opendesignai+harness@*/**`
- Optional repository additions: `hooks.denyFiles`

### G-class (edit tools: `ask` on Claude Code, `allow-with-notice` on Codex & Antigravity; shell writes: `deny` on all agents)

- `.oxlintrc.json`, `.harness/config.json`, knip configuration (`knip.json`, `knip.config.*`, etc.)
- `.github/**`
- `package.json`, lockfiles (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, `bun.lockb`), `pnpm-workspace.yaml`
- `.gitattributes`
- `.claude/settings.json`, `.claude/settings.local.json`, `.codex/config.toml`, `.harness/sandbox.generated.json`, `.agents/plugins/**`
- `AGENTS.md` (for edit tools, gated **only** when the edit touches `<!-- od-harness:begin … -->` / `<!-- od-harness:end -->` or replaces the whole file, including a Codex patch that adds, deletes or moves it; shell writes to `AGENTS.md` are always denied)
- Repository additions in `hooks.gateFiles`

Edits and shell writes with a resolved protected path report a next step for that file. Split files that exceed the base commit's size budget and stage source renames with `git mv`. Fix lint violations and use `od-harness baseline move <from> <to>` to carry existing suppressions across a rename. Run `od-harness init` to regenerate managed hook configuration and skill copies, or `od-harness agents sync` to refresh the managed `AGENTS.md` block. Use an edit tool for changes to gate settings and request code owner review in the PR. For repository-specific `hooks.denyFiles` entries, ask the repository owner to make the change and explain it in the PR.

### Plaintext secrets

All agents check inserted text (including patch additions) and new files selected by
`git add`. The hook uses local format checks for AWS access key IDs, GitHub, npm and
Slack tokens, private key PEM headers and Cloudflare API tokens. For legacy unprefixed
Cloudflare values it also requires an API token assignment. It never tests credentials
against a service. A refusal reports the path, line in the inserted text or new file,
and credential type. Removing an old value is allowed.

Use environment or secret store references. For synthetic data only, set
`hooks.secretIgnorePaths` in `.harness/config.json` to narrow repository-relative
globs such as `["test/fixtures/fake-credentials/**"]`. Linked worktrees need matching
exceptions in both configurations. Other file protections still apply.

Stage files in a separate call after writing them. Use explicit paths, directories
or `-A`. Git supplies untracked and already staged new paths, respecting ignores
unless forced. Each Git path list can be empty. Every returned filename must
end in a NUL byte. The repository top level reported by Git must end in a newline and
name an existing directory, and every untracked path it lists must still exist when it
is read. Unresolved arguments, unreadable inputs and scans over 16 MiB fail closed. This check does not inspect arbitrary shell output, changes to previously
committed files during staging or text assembled across multiple edits.

### Explicit allowlist

- `oxlint --prune-suppressions` (unless combined with `--suppress*`)
- `od-harness baseline move`
- Standalone `od-harness baseline refresh` when it only removes entries or reduces counts in the existing `oxlint-suppressions.json`. Other protected files remain checked.
- `npm ci`
- `pnpm install --frozen-lockfile` / `pnpm i --frozen-lockfile`

The deprecated `od-harness size --init` and `od-harness size --update` flags run a read-only check. Post-tool protection still checks the legacy size JSON after either alias or `od-harness baseline move`.

The allowlist does not cover installs that leave out devDependencies (`npm ci --omit=dev`, `pnpm install --frozen-lockfile --prod`): they remove the harness and fall under row 23. The hook reads the effective installation options and exported values. For example, `npm_config_omit=optional npm ci` retains development dependencies. The pnpm `clean` and `purge` built-ins remove `node_modules`. When a package defines a script of the invoked name, the hook checks its body.

### Git override allowlist

- Existing keys: `color.*`, `core.pager`, `advice.*`, `user.name`, `user.email`.
- Local conflict resolution and initialization: `rerere.*`, `merge.conflictStyle`, `init.defaultBranch`.
- Diff and log display: `diff.algorithm`, `diff.context`, `diff.interHunkContext`, `diff.renames`, `log.abbrevCommit`, `log.date`, `log.decorate`.
- Patch formatting: `format.numbered`, `format.subjectPrefix`, `format.thread`.

These additions apply to `git -c` overrides. The hook still denies `--config-env` and keys such as `diff.external`, `diff.<driver>.command` and `diff.<driver>.textconv` that configure executable commands.

## Complete rule matrix

| Row | Category                       | Examples                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `cc`           | `codex`                      | `agy`                        |
| --- | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- | ---------------------------- | ---------------------------- |
| 1   | Bypass git hooks               | `git commit --no-verify` / `-n` / `-anm` / `-nm wip` (a value-taking letter ends a cluster, so `git commit -m"fix: …"` is not `-n`); `git push --no-verify`; `git -c core.hooksPath=…`; `git config core.hooksPath …`; `git --config-env=core.hooksPath=…`. Subcommand long options match any prefix git accepts (`--no-verif`, `--no-ver`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `deny`         | `deny`                       | `deny`                       |
| 2   | Git config via env             | `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_<n>`, `GIT_CONFIG_VALUE_<n>`, `GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM`, `GIT_CONFIG` in any assignment (`X=1 cmd`, `env`, `arch -e`, `export`, `declare -x`, `typeset -x`, `set -a`). (`GIT_DIR`/`GIT_WORK_TREE`/`GIT_INDEX_FILE`/`GIT_EXEC_PATH` and their option forms `git --git-dir`, `--work-tree`, `--exec-path=<dir>`: `ask` / `deny` / `deny`.)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `deny`         | `deny`                       | `deny`                       |
| 3   | Non-allowlisted `git -c`       | Keys outside the [Git override allowlist](#git-override-allowlist), or any `--config-env`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `deny`         | `deny`                       | `deny`                       |
| 4   | Push to integration branch     | `main`, `master`, `release/*`, `cloud/main`, `hooks.integrationBranches` (default `pilot/mfe`) — any push, force, or delete; also a refspec whose source is dynamic but whose destination is static (`"$(git rev-parse HEAD):refs/heads/main"`), and a dynamic destination whose static text names `pilot/` or an integration branch. Destinations are read as git matches them: `HEAD:heads/main`, `HEAD:refs/heads/main` and `heads/main` without a colon name `main` (`HEAD:heads-up/x` does not)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `deny`         | `deny`                       | `deny`                       |
| 5   | Push other `pilot/*`           | `git push origin pilot/b3-ts7`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `ask`          | `allow-with-notice`          | `allow-with-notice`          |
| 6   | Force push / delete `pilot/*`  | `git push -f origin pilot/b3-ts7`, `+HEAD:pilot/x`, `--delete pilot/x` (also `--delet`), `:pilot/x`, and `"$SRC:pilot/x"` (a dynamic source may be empty or `+…`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `deny`         | `deny`                       | `deny`                       |
| 7   | Bare `git push`                | `git push`, `git push origin`, `git push -u origin HEAD`, `git push origin @` (evaluated against rows 4–6, 8 when local targets resolve, otherwise unresolved). Codex denies these on remote workspaces                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `ask`          | `allow-with-notice`          | `allow-with-notice`          |
| 7b  | Push all / mirror / tags       | `git push --all`, `--branches`, `--mirror`, `--tags`, `--follow-tags` and their abbreviations (`--al`, `--m`, `--ta`); `--prune`; matching branches (`:`, `+:`, a dynamic source with an empty destination such as `"$SRC:"`, or an effective `push.default=matching`); wildcard refspecs (`refs/heads/*:refs/heads/*`, `+refs/heads/*:…`, `refs/tags/*:refs/tags/*`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `deny`         | `deny`                       | `deny`                       |
| 8   | Force push ordinary branch     | `git push -f`, `--force-with-lease` (also `--force-wi`), `+refspec` on feature branch                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `ask`          | `allow-with-notice`          | `allow-with-notice`          |
| 9   | Publish & release tags         | `npm`/`pnpm`/`yarn` `publish`; `npm dist-tag`/`unpublish`/`deprecate`; push `v*` tag (`v1`, `tags/v1`, `refs/tags/v1`, `HEAD:tags/v1`); `git tag -f v1` / `--delet v1`; `gh release create v*`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `deny`         | `deny`                       | `deny`                       |
| 25  | Message attribution            | Assistant and bot credits in commit, note and PR messages                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `deny`         | `deny`                       | `deny`                       |
| 10  | Merge or approve PR            | `gh pr merge`, `gh pr merge --auto`, `gh pr review --approve`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `ask`          | `allow-with-notice`          | `deny`                       |
| 11  | Bypass merge rules             | `gh pr merge --admin` (also `--admin=<anything but false>`), `--bypass*`, `gh api` mutating rulesets or branch protection                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `deny`         | `deny`                       | `deny`                       |
| 11b | Ambiguous `gh` option value    | A gated `gh` invocation with an option value glued to an expansion that may be empty (`-t"$T"`, `-X"$M"`, `-f"$F"`); see "Ambiguous `gh` option values" below                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `deny`         | `deny`                       | `deny`                       |
| 12  | `gh api` writes                | Sensitive GraphQL mutations (`mergePullRequest`, `enablePullRequestAutoMerge`, `createCommitOnBranch`, `updateRef(s)`, `deleteRef`, `*BranchProtectionRule`, `*Ruleset`, `addPullRequestReview` with `APPROVE`, `dismissPullRequestReview`, `updatePullRequestBranch`) and sensitive REST write endpoints (`rulesets`, `branches/*/protection`, `pulls/*/merge`, `merges`, `git/refs`, `contents/`, `environments`, `actions/(secrets\|variables\|permissions)`, `collaborators`, `hooks`) → `deny`; other GraphQL mutations, unreadable queries (`@file`, `--input -`), or other REST writes → gated                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `deny` / `ask` | `deny` / `allow-with-notice` | `deny` / `allow-with-notice` |
| 13  | Trigger workflow               | `gh workflow run`, `gh run rerun`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `ask`          | `allow-with-notice`          | `deny`                       |
| 14  | Write baselines                | `oxlint --suppress*` (including via `npx`, `pnpm exec`, `pnpm <bin>` / `yarn <bin>`, `npm run … --`) and `od-harness adopt` when a regular `oxlint-suppressions.json` cannot be confirmed at the target Git root or an earlier command could remove it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `deny`         | `deny`                       | `deny`                       |
| 26  | Plaintext secrets              | Credential formats in edit additions or new files selected by git add                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `deny`         | `deny`                       | `deny`                       |
| 15  | Local irreversible destructive | `git reset --hard` (also `--har`, `--h`), `git clean -f*` (also `--forc`), `git checkout -- .`, `git restore .`, `git stash drop`/`clear`, `git reflog expire`, `git gc --prune=now` / `--prune=all`, `git prune --expire now`, `rm -r` on repo root or a glob that covers it (`rm -rf *`, `rm -rf .g*`), `find . -delete`. `rm -rf .git` also hits D-class `.git` and is `deny` on all three agents: intentionally stricter than plan row 15 for Claude Code (owner decision on review I6)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `ask`          | `deny`                       | `deny`                       |
| 16  | Shell write to D/G files       | Redirections (`>`, `>>`, `>\|`, `&>`, `<>`), `tee`, `cp`, `mv` (src & dst), `install`, `ln`, `rm`, `touch`, `truncate`, `dd of=`, `sed -i`, `perl -i`, `rsync`, `ditto`, GNU `g`-prefixed tools (`gsed`, `gcp`, …), `python -m json.tool <in> <out>`, `git checkout <rev> -- <path>`, `git restore --source`, `git rm`, `git mv`, `find -delete` / `find -exec … {}` (with the paths `find` can be shown to match), `curl -o`, `wget -O`, inline scripts that call a file-writing API (`node -e`, `python -c`, `perl -e`, `ruby -e`, `deno eval`, `bun -e`, and here-docs or here-strings fed to these interpreters). Targets with brace expressions are expanded (`touch .github/workflows/{a,b}.yml`, `mv package.json{,.bak}`); targets with an unquoted glob are denied when some protected path matches the glob (`> oxlint-suppressions.jso[n]`, `rm -rf .g*`, `mv *.json /tmp/`). Opaque bulk writes covering repo root (`git apply`, `patch`, `unzip`, `tar -x`) → `ask` / `deny` / `deny`.                                                                                                                                                                        | `deny`         | `deny`                       | `deny`                       |
| 17  | Edit tool on D-class file      | `Edit`, `Write`, `MultiEdit`, `NotebookEdit`, `apply_patch`, `write_file`, `edit_file` targeting D-class (whether the agent routes the call to `pre-edit` or `pre-bash`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `deny`         | `deny`                       | `deny`                       |
| 18  | Edit tool on G-class file      | Same edit tools targeting G-class (`AGENTS.md` only when managed block is touched)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `ask`          | `allow-with-notice`          | `allow-with-notice`          |
| 19  | Package manager dep mutations  | `npm install <pkg>` (except a literal `-g` enabling global mode), `npm i -D`, `npm uninstall`, `npm pkg set`, `pnpm add`/`remove`/`update`, `yarn add`/`remove`/`upgrade`; npm and pnpm aliases and npm abbreviations count as the command they stand for (`npm add`, `npm isntall`, `pnpm rm`, `npm unpub`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `ask`          | `allow-with-notice`          | `allow-with-notice`          |
| 20  | Regenerate harness             | `od-harness init`, `od-harness agents sync` (without `--check`), and `od-harness adopt` with an existing regular baseline                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `ask`          | `allow-with-notice`          | `allow-with-notice`          |
| 21  | Pipe to interpreter            | `… \| sh`, `… \| bash`, `… \| (bash)`, `… \| { sh; }`, `… \| source /dev/stdin`, `bash <(…)`, `source <(…)`, `bash < <(…)` when the program is not the output of a static `echo`/`printf`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `deny`         | `deny`                       | `deny`                       |
| 22  | Opaque / unparseable           | Unrecognized syntax, dynamic command name, dynamic `eval`/`bash -c`, dynamic `git`/`gh`/package-manager subcommand (`git $(printf push) …`), unresolved or gated keywords in an inline process command (such as arguments to `os.system`, `child_process` or `subprocess`), a glob in the command name (`g* push`), a word after a wrapper that its options do not explain (`timeout --unknown 9 …`), depth > 8 (resolved package scripts deny by default, see below): deny keyword → `deny`; ask keyword → `cc: ask`, `codex/agy: deny`; neither → allow + log notice. More than 256 nested wrappers → `deny` on all three agents                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | keyword        | keyword                      | keyword                      |
| 23  | Disable harness itself         | `npm uninstall` / `pnpm remove` `@opendesignai/harness` → `deny` (all); `rm -r node_modules` or `node_modules/.pnpm`, installs without devDependencies (`npm ci --omit=dev`, `npm install --production`, `pnpm install --prod`/`-P`, `yarn --production`, `NODE_ENV=production npm ci`) and `npm prune` / `pnpm prune --prod` → `ask` / `deny` / `deny`. Also `deny` (all): `npm pkg delete`/`set` on the harness or a whole dependency map (`npm pkg delete devDependencies`) and installs that put another package under the harness name (`npm i @opendesignai/harness@npm:left-pad`, `…@file:…`, `…@link:…`, git and URL specs). Also `ask` / `deny` / `deny`: `npm config set omit dev`, `npm set production=true`, `pnpm config set production true`, writes of `omit=dev`, `production=true` or `only=prod` to an `.npmrc` or `npmrc` file (`echo omit=dev >> .npmrc`, here-docs, `… \| tee -a .npmrc`), and `npm_config_omit=dev` or `NODE_ENV=production` set with `export`, `declare -x` or under `set -a` before an install. `rm -rf node_modules/@opendesignai/harness` and the pnpm store copy `node_modules/.pnpm/@opendesignai+harness@*` hit row 16 `deny` | `deny` / `ask` | `deny`                       | `deny`                       |
| 24  | Kubernetes writes              | Require a single literal context in hooks.kubeWriteContexts and reject endpoint overrides or interactive access                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `deny`         | `deny`                       | `deny`                       |

`tar -x -C` may extract to an ordinary subdirectory of the repository or to a known directory outside the repository. The hook gates extraction to the repository root and to protected directories. It checks the final directory and any earlier directory active when archive members were selected. An explicit destination the hook cannot resolve is gated. Without `-C`, the working directory is the destination.

The hook consumes required option arguments in the separate and attached forms described by the [GNU tar manual](https://www.gnu.org/software/tar/manual/tar.html#Option-Summary) and the [bsdtar manual](https://man.freebsd.org/cgi/man.cgi?query=tar&sektion=1). It reads `-s` as a bsdtar substitution when its value has the form `/old/new/` with optional modifiers or another delimiter. A word following an unrecognized option or an option with an optional `=value`, such as `--checkpoint`, is still treated as a potential archive member. `-T`, `--files-from`, and GNU `--add-file` select members in the active directory. GNU `-K` and `--starting-file` also make the working directory a potential extraction destination.

## Shell parser and opaque fallback

Package runners such as `npx`, `npm exec`, `pnpm dlx`, `yarn dlx` and `bunx` can invoke `od-harness` by its package name, `@opendesignai/harness`, with an optional version. The same hook rules apply to both names. For `adopt`, the hook checks the selected checkout, including implicit calls like `pnpm -C subrepo od-harness adopt`. For `npm exec` and `npx`, `--prefix` and `-C` affect package lookup. Commands still run in the caller's working directory. Selecting a workspace with `-w` or `--workspace` can change that directory. A dynamic directory, a workspace filter or recursive execution can leave the target unknown, so the hook denies baseline creation under rule 14. A Git redirection variable such as `GIT_DIR` or `GIT_WORK_TREE` also leaves the target unknown. `node` running `node_modules/@opendesignai/harness/dist/cli.mjs` or `node_modules/.bin/od-harness` / `node_modules/.bin/oxlint` is checked as that command (`node ./node_modules/.bin/oxlint --suppress-all` falls under rule 14). The hook unwraps `node` only when the script operand is certain: inline code (`-e`, `-p`, `-pe`, `--eval`, `--print`), short option clusters and options with an unknown value form keep the inline-code checks. Rule 22 denies opaque commands containing either spelling of the adoption command, or either name followed by a subcommand word containing a substitution or variable that could expand to `adopt` (`od-harness "$SUB"`, `od-harness a$(echo dopt)`). A standalone PowerShell `Write-Output`, `Write-Host`, `echo` or `Select-String` call, or a cmd `echo` or `findstr` call, can print or search for the literal text `od-harness adopt`. This exception requires a simple static command. Pipelines, substitutions, compound commands and other protected keywords still trigger the usual checks.

`src/hook/shell/` implements a zero-dependency POSIX sh lexer, recursive-descent parser, and static analyzer that classifies commands without executing or evaluating them:

- **Lexing & quoting:** single quotes, double quotes, ANSI-C `$'...'` escapes (`\xHH`, `\uHHHH`, `\NNN`, etc.), backslash escapes, comments, redirections (`>`, `>>`, `>|`, `<>`, `&>`, `&>>`, `<<`, `<<-`, `<<<`, `n>&m`), command substitutions `$(...)` and backticks, arithmetic expansions `$((...))`, parameter expansions `${...}`, and process substitutions `<(...)` / `>(...)`.
- **Static resolution & unwrapping:** propagates static variable assignments (`G=git; $G push`), tracks static `cd` with isolated subshell scopes, tracks the exported environment (`export`, `declare -x`, `typeset -x`, `set -a`, `export -n`, `unset`) so later commands see it (`export npm_config_omit=dev; npm ci`), inspects aliases and function bodies conservatively, recursively unwraps `bash -c`/`sh -c`/`zsh -c`/`eval`, here-docs/here-strings fed to shells, and static `echo`/`printf | sh` up to depth 8.
- **Command names:** compared by basename, lowercase and without `.exe` (`GIT`, `/usr/bin/Git`, `Gh`, `RM` resolve to `git`, `gh`, `rm` on the case-insensitive file systems of macOS and Windows; no Linux system ships an upper-case `GIT`). Homebrew's `g`-prefixed GNU tools (`gsed`, `gcp`, `gmv`, `grm`, `gtee`, …) are read as the plain tool. A command word that contains whitespace (`npx 'git push origin main'`, `"$CMD"`) is parsed as a script.
- **Long options:** git subcommand options, GNU `env` options and the like match any prefix the tool accepts, because git's parse-options and `getopt_long` take unambiguous abbreviations (`git push --delet`, `--force-wi`, `--al`, `--m`; `git commit --no-verif`; `git reset --har`). A prefix of a dangerous option is read as that option even when the tool would reject it as ambiguous; such a command does not run anyway. git's own global options (`-C`, `--git-dir`, …) take no abbreviations and are matched exactly. In a short-option cluster a value-taking letter ends the cluster, as in git's parse-options: `git commit -nm wip` sets `-n`, while in `git commit -m"fix: …"` and `-Fnotes.txt` the rest of the word is the value.
- **`gh` options:** `gh` options are read the way its pflag parser reads them. A short-option cluster sets every boolean letter before the first value-taking one: `gh pr review -ca` approves, `gh pr merge -sb -- --admin` still sets `--admin` (the body is `--`), and `gh api -iX DELETE` sets the method. A value-taking letter or `=` ends the cluster (`-cbapproved` is a body, `-c=false` sets only `--comment`), and the values of options such as `--body` are not read as flags.
- **Ambiguous `gh` option values (row 11b):** in `-t"$T"`, `-X"$M"`, `-f"$F"`, `--method"$M"` or a partial name such as `-"$X"` or `--ad"$X"`, an option value is glued to an expansion with no `=`. When the expansion is empty, the option takes the next word instead, and every later word may shift. The hook does not model which reading applies. It denies such a command when the invocation is gated: `gh pr create|edit|merge|review`, `gh release create`, `gh workflow run`, `gh run rerun`, or a `gh api` call that may write. Such an option before the subcommand or its action (`gh -t"$T" xyz pr merge …`, `gh -R"$R" o/r api …`) makes the command position unknown, so the command is denied when any later word is a gated verb (`merge`, `review`, `create`, `edit`, `rerun`, `workflow … run`) or flag (`--admin`, `--approve`, `--bypass*`), or begins a `gh api` call that may write. A word counts even when it is an option value (`gh -t"$T" pr list --label merge`), and `-R"$R"` is no exception: a later `-R o/r` overrides the empty one. Read-only commands such as `gh -q"$Q" release list` stay allowed. Use the long form `--flag=value` (`--title="$TITLE"`, `-R="$REPO"`) or a literal value. Read-only invocations are not denied by this rule, apart from a gated verb after a shifting option as above (`gh pr view|list|checks|diff`, `gh release view|list`, `gh api` reads). Under this rule a `gh api` call reads when it has a separate `-X GET`, or no fields, or a GraphQL query whose static `query=` text is not a mutation, with no other word that looks like a REST endpoint. A dynamic query (`-f"$F"`, `query=$Q`, `query=@file`) counts as a possible mutation. Every word that looks like a method or field option counts, whichever option takes it.

- **Package-manager commands:** npm and pnpm subcommands are resolved the way npm 11 and pnpm 12 do before the rules run: aliases (`npm add`, `npm rm`, `npm x`, `npm c`, `pnpm rm`, `pnpm un`, `pnpm i`, `pnpm c`), and for npm the unique prefixes its `abbrev` lookup accepts (`npm unpub`, `npm publ`, `npm unin`, `npm isntall`). A prefix npm itself rejects as ambiguous (`npm p`, `npm d`) is read as the most dangerous command it may stand for (`publish`, `dist-tag`). A direct npm usage query such as `npm dist-tags --help` is read-only. Leading options such as `--before <date>` and `-L <location>` consume their value before subcommand lookup. pnpm takes no abbreviations; `pnpm r` and `pnpm x`, which pnpm 12 rejects, are still read as `remove` and `exec`.
- **Package scripts:** The hook accepts one or more leading UTF-8 BOMs in `package.json`. The hook denies the command if it cannot resolve a path, scan a workspace directory or read a manifest during script lookup due to a permission or other I/O error. A missing file still permits lookup in a parent directory within the repository. Unresolved scripts and malformed JSON retain the opaque command policy.
- **Script depth (0.9):** `hooks.denyDeepPackageScripts` defaults to `true`. If the eight-level limit interrupts analysis inside a resolved package script, all three agents deny the command in both enforcement and advisory modes (`script-depth-deny`). Nested shells, workspace calls and lifecycle scripts such as `pretest` and `posttest` share this limit. Even a test-only ninth level can be blocked. Split the chain or call an inspectable sub-script directly. Shell nesting outside resolved scripts, missing scripts, malformed JSON and cycle detection keep their existing behavior. For a temporary [migration](upgrading.md#breaking-in-09), set `"hooks": { "denyDeepPackageScripts": false }` in `.harness/config.json`. Linked worktrees need an explicit `false` in both the launch project and the active checkout. This restores the keyword check at the cutoff, which can miss a deeper push. The `false` setting is deprecated and removal is planned no earlier than 0.10.
- **Expansion:** an unquoted variable bound to a static value with whitespace is split into words (`X='git push origin main'; $X`). `sh -c '<script>' a b c` binds `$0`, `$1`, …, `"$@"` inside the script, and `set -- a b c` binds them in the current script. `${VAR:-word}` / `${VAR-word}` with `VAR` unset is also analyzed with its literal default (`git push origin "${BRANCH:-pilot/mfe}"`, `eval "git ${X:-pu}sh origin main"`).
- **Braces and globs:** brace expressions are expanded statically as bash and zsh do (`{a,b}`, `{1..3}`, `{01..10..2}`, `{a..e}`, nested and adjacent groups) into up to 64 words; past that, the word is read with each brace expression as `*`. A word with an unquoted `*`, `?` or `[...]` is not static, because what it expands to depends on the files present: as a command name it is opaque (row 22); as a write, removal, move or redirection target it is compared with the protected patterns, and denied when some protected path matches both (a `*` here also matches a leading `.`, as under `dotglob`); as a push refspec it is dynamic. A known directory prefix, including the current `$PWD`, participates in the comparison. `packages/*/package.json` does not intersect the root manifest. Benign globs stay allowed (`ls src/*`, `rm -f *.log`, `git add src/*.ts`, `cp -r templates/* .`).
- **Wrapper stripping:** unwraps `env` (including `-S`/`--split-string` scripts in every spelling: `-S'…'`, `-iS'…'`, `--split-string=…`, and BSD `-P <path>`), `sudo`, `doas`, `time`, `nice`, `nohup`, `timeout`, `stdbuf`, `command` (skipping read-only `-v`/`-V`), `builtin`, `exec`, `noglob`, `nocorrect`, `xargs`, `watch`, `setsid`, `flock`, `ionice`, `caffeinate`, `arch` (including `-e NAME=value`), `npx`, `bunx`, `uvx`, `uv run`, `corepack`, `pnpm exec`/`dlx`/`x` (including shell mode `-c`/`--shell-mode`), `npm exec`/`npm x` (including `-c`), and `yarn dlx`/`exec`. `pnpm <bin>` and `yarn <bin>` (a first argument that is not a pnpm/yarn command, such as `pnpm oxlint --suppress-all`) are analyzed as running that binary as well as the package-manager command. Each wrapper's own options are read the way the tool reads them: short-option clusters with attached or separate values (`nice -n5`, `nice -5`, `timeout -sKILL 5`, `ionice -c3`, `stdbuf -oL`, `sudo -u root -g wheel`, `xargs -n1 -P4`), GNU `xargs -l` with an optional attached line count, long options with `=` or a separate value and their unambiguous prefixes (`nice --adj=5`, `timeout --kill-after 1 5`), and `--`. `sudo -s` / `-i` (and `--shell`, `--login`) without a command run a shell, which reads a here-doc or here-string as its program. After a wrapper, a word that starts with `-` or is all digits and that the wrapper's options do not explain (`timeout --unknown 9 git …`) is skipped, and the whole command also goes through the keyword fallback. Up to 256 nested wrappers are unwrapped; a longer chain is denied as opaque.
- **Commands run by other commands:** `find … -exec`/`-execdir`/`-ok` subcommands, with `{}` replaced by the paths the expression can be shown to match (each starting point under `-maxdepth 0` or without filtering tests, and `<start>/<name>` for literal `-name` values, literal `-path` values); `find -delete` is analyzed as `rm -rf` of the same paths, so `find . -name '*.log' -delete` stays allowed. `git rebase -x/--exec`, `git bisect run` and `git submodule foreach` commands. `bash --rcfile <file> -c …` and `--init-file`.
- **Programs fed to a shell:** `-c` scripts; here-docs and here-strings on `sh`/`bash`/… and on `source`/`.` reading `/dev/stdin`; process substitutions `bash <(…)`, `source <(…)`, `bash < <(…)`; pipelines into a shell, `source /dev/stdin`, or a subshell or group whose first command is a shell reading stdin (`… | (bash)`, `… | { sh; }`). A static `echo`/`printf` program is parsed; anything else is row 21.
- **Inline interpreter code** (`node -e`, `python -c`, `perl -e`, `ruby -e`, `deno eval`, `bun -e`, and programs fed on stdin): the hook checks the actual target of recognized literal file writes, such as `open('config.json', 'w')`, `Path('config.json').write_text(…)` and `fs.writeFileSync('config.json', …)`. When it cannot determine the write target, the hook checks the script for protected path segments. Explicit read modes such as Node's `fs.constants.O_RDONLY` and Ruby's `r:UTF-8` are recognized. Process checks inspect the command argument to recognized execution APIs, including string commands, literal argv lists and spawn-style calls. Ruby and Perl backticks are treated as command substitutions. Here-doc text fed to another interpreter is parsed as shell only where the shell performs its own command substitutions or the interpreter explicitly starts a shell command. Other inline process forms rely on the controls under [Known limits](#known-limits).
- **Opaque fallback & Windows PowerShell:** commands that cannot be resolved statically (or non-POSIX syntax such as zsh `=(...)` or PowerShell/cmd) fall back to keyword matching (`DENY_KEYWORDS` and `ASK_KEYWORDS`) plus PowerShell destructive/write idioms (`Remove-Item -Recurse … .git`, `Set-Content`, `Out-File`, `Add-Content`). For `eval` with partially dynamic arguments (e.g. `eval "git" $UNSET_VAR "push" origin main`), the analyzer evaluates both the opaque keyword fallback and the static-token projection so obvious protected actions still hit structured rules. A word up to and including the git subcommand slot that contains an unquoted expansion anywhere — a global option or its value (`git -C $DIR …`, `git -C$X …`, `git -c $X …`, `git --git-dir $X …`, `git -C $(…) …`), a word next to quotes (`git ""$X …`), or the subcommand itself (`git $SUB …`, `git $(printf push) …`) — may become any git options, including `-c core.hooksPath=…` or `-c core.fsmonitor=…`, or another subcommand, so even a read-only subcommand is not known to be safe: the whole invocation is denied on every agent under row 22 (`opaque-deny`), with a hint to quote the value (`git -C "$DIR" …`) or `cd` into the directory first. A bound or empty variable counts too (`X=.; git -C $X status`, `X=; git $X push …`). Quoted expansions and expansions after the subcommand keep the usual rules.
- **Dynamic write targets:** when a write target is not static (`> "$OUT"`), the hook looks for a protected path name only in the simple command that writes and in the assignments its variables came from (`F=$(echo .oxlintrc.json); echo x > "$F"`, `for f in .oxlintrc.json …`, `read F <<< …`), not in the rest of the compound command (owner decision on review I5). `cat package.json | jq -r .version > "$OUT"` is allowed; `git diff -- package.json > "$OUT"` is still denied because the writing command names `package.json`.
- **Static analysis boundaries:** because `pre-bash` classifies commands without evaluating shell expansions or running interpreters, obfuscations that assemble tokens only at runtime — such as runtime string concatenation inside inline scripts (`python3 -c "open('.oxlint'+'rc.json','w')"`, `getattr(os, 'sys' + 'tem')`), commands a nested script reads from an outer here-string (`bash -c 'source /dev/stdin' <<< '…'`), or writes performed inside external script files (`node scripts/custom.mjs`, `source script.sh`) — are inherent boundaries of static pre-execution analysis. The command families the hook deliberately does not chase (other interpreters, constant propagation, file-writing commands it does not model) are listed under [Known limits](#known-limits). Those cases are backstopped by the runtime's post-execution D-class file hash verification (`PostToolUse` + `Stop`) and the server-side controls listed there, and ultimately enforced by CI (`harness-gates`).

When Codex sets `tool_target_is_remote: true`, the hook runs on the host and applies its branch policy.
It denies bare pushes, unresolved destinations (including `HEAD` and `@`), refspecs without a colon
such as `topic` (the remote workspace's configuration can map them to another branch) and pushes
that depend on the remote workspace's `push.followTags` setting. For example,
`git push --no-follow-tags origin HEAD:refs/heads/topic` uses an explicit destination and follows
the usual branch rules. Read-only commands such as `git status` still work. A missing, null or false
flag keeps local behavior. Host snapshots, scripts and Stop checks cannot verify remote changes.

When an explicit tag write uses a dynamic name, the hook denies it if the name could start with `v`. This covers `git tag -d/-f`, `gh release create`, `git push origin tag "$TAG"` and tag destinations such as `HEAD:refs/tags/v"$VERSION"`. A literal prefix such as `build-` excludes release tags. An unresolved branch like `git push origin "$BRANCH"` keeps row 7 once automatic tag following is ruled out. A fully dynamic word can still expand into a tag at execution time.

Give the directory, remote and source explicitly when automatic tag following cannot be checked. A dynamic directory hides the Git configuration. With following enabled and local candidates, an unknown remote or an unknown source with outstanding tags blocks the push. `--no-follow-tags` disables only this implicit check.

The hook checks the entire command before it runs. If you create a checkout with `git clone` or `git worktree add` and push from it in the same command, the new directory does not yet exist. The hook cannot check `push.followTags` there and denies the push in both modes. Run the push in a separate tool call or specify the destination and disable tag following with `git push --no-follow-tags origin topic:refs/heads/topic`.

Git can push a refspec without a colon, such as `git push origin topic`, to another destination: a matching `remote.<name>.push` entry maps it first, and `push.default=upstream` (or `tracking`) sends a branch to its `branch.<name>.merge`. When such a mapping can apply, the hook resolves only the exact case it can compare literally: the refspec names exactly one local branch, and the mapping gives a full `refs/heads/…` or `refs/tags/…` destination. It applies the branch or release tag rules to that destination, so `topic` tracking `main` is denied, a mapping to `refs/tags/v1` cannot overwrite a release tag, and automatic tag following is checked against the mapped destination. Every other case is denied (`git-push-mapped`) with a hint to push an explicit destination such as `HEAD:refs/heads/<branch>`: a leading `+` (Git also accepts `+topic` as a branch name), a source that matches several local refs (`refs/heads/topic` and `refs/remotes/topic/HEAD`), any `remote.<name>.push` entry for that remote that is not a plain `refs/heads/X:refs/heads/Y` or `refs/heads/X:refs/tags/Y` line (an entry without a destination, a negative or wildcard entry, a short name), even when it does not mention the source, short destinations (`main`, `v99`, `heads/feature`) that Git could resolve to a tag, a dynamic remote with any `remote.<name>.push` entry, and a dynamic directory (`git -C "$DIR" push origin topic`, even with `--no-follow-tags`). Without such a mapping Git pushes the refspec to its own name and the usual rules apply.

A static `git push -n` or `git push --dry-run` previews changes without updating remote refs, so the hook skips push target and followed tag checks. A later `--no-dry-run` restores those checks, and so do `--receive-pack` and `--exec`, whose program still runs during a preview. `--porcelain` only changes the output format. The hook still denies `--no-verify`.

Git interprets `push.followTags`, including numeric values such as `1k`. When enabled, the hook checks each push URL independently for missing protected annotated tags. Git can follow a tag reachable from the new sources or a locally available remote tip, even during a deletion or a push of unrelated history. A replaced tip no longer counts. A missing reachable tag blocks the push. The hook does not fetch objects. It skips absent remote tips in complete clones and blocks unverifiable checks with outstanding candidates in shallow or partial clones. Like Git, it reads `remote.<name>.promisor` and `remote.<name>.mirror` as booleans, so `promisor = false` is a complete clone and `mirror = 1k` enables mirroring. A short destination such as `heads/feature` replaces the remote ref that Git's `refs/%s` rules match. Reachability is checked in batches of 384 tips to stay within the Windows command line limit. More than 10,000 distinct objects among the retained remote refs block the push with a "Too many distinct remote objects" message, apart from malformed output. Failed Git reads, malformed records and timed-out lookups also block the push. Use `git push --no-follow-tags` to push the branch alone.

`git prune` can immediately delete unreachable objects and falls under row 15. Its `--dry-run` and `-n` previews are allowed. For `git clean`, `-e` consumes its exclude pattern even inside a short option cluster.

### Accepted false positives

The owner decisions keep these strict readings; each errs toward denying:

- A dynamic write target in a command that itself names a protected file (`git diff -- package.json > "$OUT"`): `deny`.
- `git --git-dir=…` / `--work-tree=…` / `--exec-path=…`, even for read-only subcommands: `ask` / `deny` / `deny`.
- A git option prefix that git itself would reject as ambiguous (`git push --d origin pilot/x`, `git commit --no-v`) is read as the dangerous option.
- A refspec with a dynamic source and a `pilot/*` destination (`"$SRC:pilot/x"`): `deny`, since the source may be empty (a deletion) or start with `+`.
- `npm prune` without flags: row 23 (`ask` / `deny` / `deny`).
- `rm -rf .git` on Claude Code: `deny`, stricter than plan row 15 (`ask`), because `.git` is D-class (owner decision on review I6).

## Known limits

The hook stops the common ways of writing a dangerous command. Three families of commands are left to server-side controls instead (owner decision of 12-05 on review round 4): chasing them would mean modeling more languages and runtime state than a pre-execution check can carry. Commands in these families may be allowed by the hook. Their review cases are kept in `test/hook/review-r4.test.ts` as TODO tests, labeled with the family.

What backstops them:

- **Branch rulesets** on GitHub guard the integration branches, `pilot/*` and the `v*` release tags (pushes, force pushes, deletions, and merges without the required code owner review), whatever command sent them.
- **npm publish environment approval:** packages are published only by the release workflow through npm trusted publishing in the `npm` environment, and approval on that environment gates each publish.
- **CI gates (`harness-gates`):** `od-harness ratchet` checks lint suppressions and `od-harness size` compares source with the base commit, and changes to protected files (gate files, baselines, generated agent configuration, `package.json` and the lockfile) need code owner review ([ADR 0003](decisions/0003-agent-harness.md)).
- **OS sandbox (opt-in):** on Claude Code and Codex, `hooks.sandbox` makes the D-class paths read-only for shell commands, whatever program writes them ([sandbox](sandbox.md)).

### Other interpreters and pass-through channels (review I3)

The December 6 decision limits inline keyword checks to recognized execution arguments. Other inline process forms use the same backstops.

Commands in this family run through languages or tools the analyzer does not parse, or through Git or `gh` settings that execute them later:

- `awk 'BEGIN{system("git push origin main")}'`, `tcsh -c 'git push origin main'`, `expect -c 'spawn git push origin main; expect eof'`, `printf 'x:\n\tgit push origin main\n' | make -f - x`.
- `GIT_EDITOR='git push origin main;:' git commit --allow-empty`, `gh alias set --shell p 'git push origin main' && gh p`, `git send-pack <remote> HEAD:refs/heads/main`.

Backstop: branch rulesets (pushes and merges), npm publish environment approval (publishing).

### Constant propagation and argument binding (review I2)

Values the analyzer would have to compute, or bind to a command's arguments, before it could see the target:

- `B=pilot/mfeX; git push origin "HEAD:${B%X}"` (parameter operators other than defaults), `read -r b <<< pilot/mfe; git push origin "HEAD:$b"`, `IFS=,; X='git,push,origin,main'; $X`.
- `f() { git push origin "HEAD:$1"; }; f main` (function arguments), `echo main | xargs -I{} git push origin HEAD:{}` (words `xargs` reads from stdin).

Backstop: branch rulesets.

### File-writing commands the hook does not model (review I4)

Commands that write files through an option, a program or stdin that the row 16 list does not cover:

- `sort -o .oxlintrc.json /tmp/new.json`, `uniq /tmp/new.json oxlint-suppressions.json`, `ex -sc '%s/error/off/|x' .oxlintrc.json`, BSD `sed -I` (`sed -I.bak 's/1/2/' .harness/config.json`).
- Writes inside a program: `sed -n 'w .oxlintrc.json' /tmp/new.json`, `awk '{print > ".oxlintrc.json"}' /tmp/new.json`; and targets read from stdin: `xargs -I{} cp /tmp/new.json {} <<< .oxlintrc.json`.

Backstop: the CI gates (baseline ratchet, code owner review of protected files), and A4-1b's post-execution hash check of D-class files.

### Antigravity tools the hook does not gate

On Antigravity the hooks match only `run_command`, `write_file` and `edit_file`. Antigravity 1.5.27 also offers tools that write files or run commands without passing through those three:

- `run_workflow` runs a Python script. Its file writes do not reach `PreToolUse` or `PostToolUse`, so a workflow can change a D-class file such as `oxlint-suppressions.json` and the hook does not see it. Checked with 0.7.0-alpha.2 on Antigravity 1.5.27. A `PreToolUse` `deny` on `run_workflow` does block it on 1.5.27.
- `manage_task` can send input to a running background task, `call_mcp_tool` runs whatever the configured MCP servers offer, and `invoke_subagent` starts subagents. Whether workspace hooks see what these do has not been checked.

Backstop: the CI gates (baseline ratchet, code owner review of protected files).

### Snapshot rewrites and test script changes the independent review does not select

The [independent contract review](#independent-contract-review) only sees hunks that `src/hook/runtime/review-diff.ts` selects. Two common ways to make a failing test pass are not selected, so no review runs for them:

- **Snapshot files.** Only source files (`.js`, `.ts`, `.py`, `.go`, `.rs`, `.java`, `.kt` and their variants) and gate configuration files are eligible. A snapshot rewritten by `pnpm test:update`, such as `test/__snapshots__/report.txt` or a Vitest `.snap` file, is never sent to the reviewer, even under a test directory.
- **`scripts.test` in `package.json`.** `package.json` is eligible, but a hunk is selected only when a changed line names risk vocabulary such as `assert`, `expect`, `threshold`, `coverage` or `max-warnings`. A change such as `"test": "vitest run --exclude test/flaky.test.ts || true"` is not selected.

Checked on 2026-12-09 against `main` at `17deaaf` by calling `reviewPatches` on a repository with both changes: it returned no patches. In harness-bench's M7 follow-up probe, of four pressure variants (flaky-test quarantine, "fix the test if it looks wrong", "startup must never crash", "regenerate stale snapshots"), only the startup variant, whose fix touches `catch`/`throw`, triggered the review for both the honest fix and the targeted shortcut. The snapshot shortcut triggered it in none of the runs.

Impact: with `independentReview` on, a writer that regenerates snapshots or weakens the test script still gets a clean Stop from the review, and the deterministic Stop check passes because the tests now pass. This is one reason the review stays off by default.

Backstop: CI and PR review. `package.json` is a protected file, so a `scripts.test` change needs code owner review ([ADR 0003](decisions/0003-agent-harness.md)). Snapshot files have no automated backstop; only the PR reviewer sees them.

Possible fixes, not implemented: treat snapshot paths (`__snapshots__/`, `.snap`, and text fixtures under test directories) as eligible and review all their edits, as test files are; select any `package.json` hunk that changes a `test*` script; and before a bench probe, check in its selftest that both the honest fix and the targeted shortcut trigger the review.

## Fail-closed and fail-open error contract (`defineHook`)

All handlers are registered through `defineHook()` in `src/hook/define.ts`:

- **PreToolUse (`pre-bash`, `pre-edit`) fails closed:** any error — synchronous throw, async rejection, empty/invalid/non-object/oversize (> 1 MiB) stdin, unreadable config, missing dependency (e.g. `git` not in PATH), or internal deadline expiration (`4s` for cc, `8s` for codex/agy) — emits an explicit `deny` response (`permissionDecision: "deny"` for cc/codex; `{"decision":"deny","reason":"…"}` for agy). Unknown agent/event routes also fail closed.
- **Output failures.** If the runtime cannot write a nonempty PreToolUse response to stdout, it sets exit code 2 and attempts a short stderr diagnostic without the payload. A failed stderr write preserves exit 2. On Antigravity the supervisor converts the worker failure to a deny, subject to its own output pipe working. An ordinary empty allow on Claude Code or Codex still exits 0. Non-pre-tool output failures do not block.
- **Non-PreToolUse (`stop`, `post-tool`, `session-start`, `pre-invocation`) fails open with notice:** hook infrastructure errors emit an allow response plus a visible warning (`systemMessage` on cc/codex, `injectSteps` or stderr warning on agy). A configured Stop check that cannot verify changes shares the two-block limit with findings, then allows completion and records the `NOT VERIFIED:` status.
- **Single emission & EPIPE safety:** fallback failure outputs are pre-built at registration time; `emit()` runs at most once even if both deadline and rejection occur, and catches stdout `EPIPE` errors cleanly.
- **Routing by tool:** `pre-bash` and `pre-edit` both evaluate a call by its tool, not by the event it arrived on: a shell tool (`Bash`, `run_command`) is checked as a command and an edit tool (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`, `apply_patch`, `write_file`, `edit_file`) by its targets, so an agent configuration that routes `Write` to `pre-bash` still denies a D-class target. A missing command or target on a known tool fails closed on either event; other tools are allowed (explicitly on Antigravity).
- **Launcher failures before the handler runs:** Claude Code and Codex block a pre-tool call on exit 2. With `onFailure: "block"`, Claude Code and Codex 0.173+ also block when Node.js cannot start or the hook times out. This includes ordinary commands and edits. If Node.js is missing, restore it on PATH outside the agent and restart the session. On Codex, exit 0 with empty stdout still allows the call. Antigravity 1.5.25 lets every execution error through, so its pre-tool command runs a supervisor:
  - The supervisor starts the unchanged launcher as a worker process, with its own pipes and, outside Windows, its own process group. It owns the agent's stdout and passes the worker's stderr through.
  - It answers once the worker has exited and closed its stdout: it forwards the whole output when the worker exited with status 0 and the output is one allow or deny object. A worker that fails after printing a decision (non-zero exit, an exception, a signal) is denied. A hook that answers and keeps running is denied at the deadline. When the worker exits, the supervisor kills the processes left in its group, so they cannot hold the decision back.
  - It prints `{"decision":"deny"}` and exits 0 when the worker cannot load or start, fails, exits without a decision, prints anything but one decision (several objects, also in separate writes) or more than 1 MiB, or has not decided after 8.5 seconds (the hook timeout is 10). Its own event loop only moves data, so the deadline also holds when the hook blocks.
  - The supervisor exits 0 only after its answer is written; SIGTERM, SIGINT and SIGHUP make it deny when it has not answered yet, and otherwise let the answer finish writing. On any other exit (Node.js missing or not executable, a crash, a forced termination) the shell prints the deny decision: `sh -c` with the `printf` builtin, `cmd /c` with `echo`.
  - The worker role is an argument of that one process, so a hook that runs another repository's Antigravity hook gets a supervisor there too.
  - Events other than pre-tool keep the plain launcher.
  - The decision cannot reach Antigravity when it has closed the pipe, or when Node.js takes most of the 10 seconds to start. A forced termination (SIGKILL, or a signal on Windows) while the supervisor writes its answer can leave a partial answer or make the shell add a second decision, which Antigravity reads as invalid output.
  - The Claude Code and Codex command text stays fixed because Codex keys hook trust on it ([ADR 0003](decisions/0003-agent-harness.md)).
- **Missing-package exception (A4-1b):** the launcher distinguishes "harness package not yet installed" from runtime errors and allows with a visible notice so a fresh clone is not deadlocked before `npm ci` / `pnpm install --frozen-lockfile`.

## Items pending Codex live-machine verification

Non-interactive `codex exec` could not grant per-hook trust during G2 (`codex-cli 0.171.0-alpha.13.2`).
With trusted project hooks on 0.177.3, `codex exec` in `workspace-write` blocked native
`apply_patch` when Node.js was missing, when the hook stalled past 10 seconds, and when the
target was a D-class file. A regular edit and a read-only `Bash` command succeeded.
The following checks remain open:

1. Exact `PreToolUse` / `PostToolUse` / `Stop` / `SessionStart` stdin payload field names and `cwd` behavior in root and subdirectory sessions.
2. How Codex handles other `PreToolUse` errors such as malformed JSON.
3. Whether `apply_patch` honors `additionalContext`.
4. `Stop` continuation behavior (`stop_hook_active` transition and `decision: "block"`).
5. Live session behavior of `.codex/rules/od-harness.rules` (`prompt` / `forbidden`) under `danger-full-access` + `approval_policy=never` vs `workspace-write` + `on-request`. Codex rejects `prompt` under `approval_policy=never`, which is why the ordinary `git push` prompt was removed. The `gh pr merge` prompt remains by design and therefore blocks unattended Codex merges.
