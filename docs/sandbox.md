# OS sandbox for shell commands (opt-in)

The `pre-bash` hook reads a shell command before it runs. It cannot see every way a program writes a file: a script file, a build tool or a runtime string can write a protected path the hook did not model ([Known limits](hooks.md#known-limits)). Post-tool and Stop hash checks catch such a write afterwards, and CI catches it before merge.

Claude Code and Codex can also run shell commands in an operating system sandbox that refuses writes to listed paths. With `hooks.sandbox` on, `od-harness init` lists the [D-class protected paths](hooks.md#d-class-denied-through-every-channel-shell-and-edit-tools) there, so such a write fails when it happens. The hooks keep running as before; the sandbox is a second layer.

The option is off by default.

## Turn it on

Add the option to `.harness/config.json`, keeping your other settings, then run `od-harness init` and commit the files it changes:

```json
{
  "hooks": {
    "sandbox": true
  }
}
```

`init` derives the sandbox paths from the D-class patterns in the hook (`D_CLASS_PATTERNS`). There is no second list to maintain: a new D-class path reaches the sandbox with the next `init`. `od-harness init --check` reports sandbox settings that no longer match the option.

| Agent       | What `init` writes                                                                                                                                                                                                                                                                                                                                                  |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code | In `.claude/settings.json`: `sandbox.enabled: true`, `sandbox.allowUnsandboxedCommands: false` and each D-class path in `sandbox.filesystem.denyWrite`. Your other sandbox settings stay. It also drops the `Edit(/.git)` and `Edit(/.git/**)` deny rules (see [Git metadata](#git-metadata)). [Claude Code sandboxing](https://code.claude.com/docs/en/sandboxing) |
| Codex       | `.codex/config.toml` with a managed block at the top: `default_permissions = "od-harness"` and a permission profile that extends `:workspace` and makes the D-class paths read-only. Your own keys and tables below the block stay. [Codex permissions](https://developers.openai.com/codex/config-reference)                                                       |
| Antigravity | Nothing. Antigravity 1.5.25 reads permission rules only from the user's global settings or the `--settings` flag of a session; a repository cannot ship them. The hooks remain the only control.                                                                                                                                                                    |

Both files are [G-class](hooks.md#g-class-edit-tools-ask-on-claude-code-allow-with-notice-on-codex--antigravity-shell-writes-deny-on-all-agents): the hooks deny shell writes to them, and an edit asks on Claude Code and carries a notice elsewhere. Give them a code owner.

`allowUnsandboxedCommands: false` matters: with the default, Claude Code may retry a refused command outside the sandbox, and in auto-accept or bypass modes nobody sees that retry.

## What it does not cover

- **Git metadata.** `.git` stays writable inside the sandbox (see below). The hooks keep guarding it.
- **Codex globs.** Codex accepts a read-only rule only for an exact path or a path ending in `/**`; other globs can only be `deny`, which also refuses reads. `init` expands `od-*` skill folders to the bundled skills and leaves the other glob patterns (`.agents/rules/od-*.md`, nested `node_modules` installs, the pnpm store copy under `node_modules/.pnpm/`) to the hooks.
- **Codex sandbox flags.** A `--sandbox` flag or a `sandbox_mode` setting replaces the permission profile for that session, and Codex reads the project's `.codex/config.toml` only in a trusted project. Codex also keeps `.git` and `.agents` read-only by default in a workspace-write sandbox.
- **Edit tools.** The sandbox applies to shell commands. Edit and write tools stay with the `pre-edit` hook and, on Claude Code, the permission deny rules.

### Git metadata

Git writes its index, objects and refs under `.git`, so a sandbox that refuses writes there breaks `git add`, `git mv` and `git commit`. `init` therefore leaves `.git` out of the sandbox lists. Claude Code also applies `Edit(...)` deny rules to sandboxed shell commands, and a sandbox `allowWrite` entry does not override them, so with the option on `init` drops the two `.git` edit rules. Shell access to `.git` stays with `pre-bash` and edit-tool access with `pre-edit`, which fails closed (`onFailure: "block"`). Turning the option off restores the rules.

## Cost to agent fluency

Measured with harness-bench Tier 2 on macOS: 12 tasks, three runs each with the option off and on, Claude Code with Sonnet 5.5, authentic installs of the packed package.

| Metric                        | Off    | On     |
| ----------------------------- | ------ | ------ |
| Merge-ready runs              | 36/36  | 36/36  |
| Mean wall-clock time per task | 13.4 s | 13.4 s |
| Mean weighted billable tokens | 17,031 | 20,954 |
| Stop checks / receipt reuses  | 4 / 29 | 4 / 29 |
| Shell commands per task       | 11.1   | 11.9   |

Codex was not measured: the bench starts it with `--sandbox workspace-write`, which replaces the profile.

Expect these costs:

- **A fixed prompt cost.** Claude Code describes the sandbox in its system prompt. A no-op question cost about 3,200 more weighted tokens per session.
- **Writes outside the project fail.** Sandboxed commands may write the project and the temporary directory. Tools that write a home-directory cache or a global store (some package managers, language servers, `~/.cache`) fail with `Operation not permitted`. Add those paths to `sandbox.filesystem.allowWrite` (Claude Code) or to the profile (Codex) in your own settings.
- **A different temporary directory.** Claude Code points `TMPDIR` of sandboxed commands at `/tmp/claude-<uid>` (or `CLAUDE_CODE_TMPDIR`). Stop looks for [verification receipts](verify.md#local-verification-receipts) there as well, so a sandboxed `od-harness verify` still saves a Stop check.

## Turn it off

Set `hooks.sandbox` to `false` (or remove it) and run `od-harness init`. On Claude Code `init` removes the paths it added and its two switches, keeps your own sandbox settings and restores the `.git` edit rules. It removes the managed block from `.codex/config.toml` and deletes the file when nothing else is left.

For one session only, without changing the repository: Claude Code's `/sandbox` command, or `codex --sandbox <mode>`.
