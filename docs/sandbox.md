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

`true` configures Claude Code and Codex. A list such as `["claude"]` or `["codex"]` configures only those agents.

`init` derives the sandbox paths from the D-class patterns in the hook (`D_CLASS_PATTERNS`) and the repository's `hooks.denyFiles`. There is no second list to maintain: a new D-class path reaches the sandbox with the next `init`. `denyFiles` entries are written relative to the repository root (`./policies/x.json` becomes `policies/x.json`); entries outside the repository and under `.git` are left to the hooks. `od-harness init --check` reports sandbox settings that no longer match the option.

| Agent       | What `init` merges into the existing configuration                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code | The `sandbox` key of `.claude/settings.json`: `enabled: true`, `allowUnsandboxedCommands: false`, and the D-class paths added to `filesystem.denyWrite`. Your other sandbox settings stay. It also drops the `Edit(/.git)` and `Edit(/.git/**)` deny rules (see [Git metadata](#git-metadata)). [Claude Code sandboxing](https://code.claude.com/docs/en/sandboxing)                                                                  |
| Codex       | A block at the top of `.codex/config.toml`, between `# od-harness:begin sandbox` and `# od-harness:end sandbox` lines: a permission profile `od-harness` that extends `:workspace` and makes the D-class paths read-only, and `default_permissions = "od-harness"` unless the file already sets `default_permissions`. The rest of the file stays byte for byte. [Codex permissions](https://developers.openai.com/codex/permissions) |
| Antigravity | Nothing. Antigravity 1.5.25 reads permission rules only from the user's global settings or the `--settings` flag of a session; a repository cannot ship them. The hooks remain the only control.                                                                                                                                                                                                                                      |

`init` records what it added and the switch values it replaced in `.harness/sandbox.generated.json`. Commit it with the other generated files. Turning the option off removes exactly what the record lists and restores the switches; settings you wrote yourself, including paths that were already in `denyWrite`, stay.

`init` checks everything before it writes anything. It stops with an error, and writes nothing, when:

- `.claude/settings.json` or `.claude/settings.local.json` sets `disableAllHooks`: the hooks guard `.git` once its edit rules are gone.
- The `sandbox` key is not an object, or sets `filesystem.disabled`, which would turn the added rules off.
- `.codex/config.toml` is not valid TOML, already defines a `permissions.od-harness` profile, has a `[permissions]` table that the block's keys would collide with, or has edits inside the block. Move such settings below the block or rename the profile.

When `.codex/config.toml` already sets `default_permissions`, `init` keeps that choice and says so: the `od-harness` profile is defined but not active. To use it, set `default_permissions = "od-harness"` yourself, or add the D-class paths from the block to your own profile. A `sandbox_mode` setting replaces any profile; `init` points that out too.

`.claude/settings.json` and `.codex/config.toml` are [G-class](hooks.md#g-class-edit-tools-ask-on-claude-code-allow-with-notice-on-codex--antigravity-shell-writes-deny-on-all-agents): the hooks deny shell writes to them, and an edit asks on Claude Code and carries a notice elsewhere. Give them a code owner.

`allowUnsandboxedCommands: false` matters: with the default, Claude Code may retry a refused command outside the sandbox, and in auto-accept or bypass modes nobody sees that retry.

When `init` sets `default_permissions`, the profile becomes this project's default for everyone who trusts it: workspace writes (the `:workspace` base) except the D-class paths. If you run Codex read-only by default, this project's sessions get workspace writes instead; leave `"codex"` out of the option, set your own `default_permissions` in the file, or start Codex with `--sandbox read-only`.

## What it does not cover

- **Git metadata.** `.git` stays writable inside the sandbox (see below). The hooks keep guarding it.
- **Wildcards.** `init` expands the built-in `od-*` skill folders to the bundled skills. Other wildcard patterns (`.agents/rules/od-*.md`, nested `node_modules` installs, the pnpm store copy under `node_modules/.pnpm/`, wildcard `denyFiles`) stay with the hooks where the sandbox cannot express them: Codex accepts a read-only rule only for an exact path or a path ending in `/**`, so `init` leaves them out there, and Claude Code on Linux and WSL2 reads them literally ([wildcards in sandbox paths](https://code.claude.com/docs/en/settings-reference#where-wildcards-work-in-sandbox-paths)). Claude Code on macOS applies them.
- **Codex sandbox flags.** A `--sandbox` flag or a `sandbox_mode` setting replaces the permission profile for that session, and Codex reads the project's `.codex/config.toml` only in a trusted project. Codex also keeps `.git` and `.agents` read-only by default in a workspace-write sandbox.
- **Other tools.** The sandbox and the `pre-bash` hook apply to Claude Code's Bash tool. Edit and write tools stay with the `pre-edit` hook and the permission deny rules. Other shell tools (PowerShell, Monitor) have no od-harness hook; deny them in your settings if the repository needs that.
- **A sandbox that is not running.** Claude Code runs commands without a sandbox when the platform lacks it, or when your own settings turn filesystem isolation off. The hooks still apply.

### Git metadata

Git writes its index, objects and refs under `.git`, so a sandbox that refuses writes there breaks `git add`, `git mv` and `git commit`. `init` therefore leaves `.git` out of the sandbox lists. Claude Code also applies `Edit(...)` deny rules to sandboxed shell commands, and neither a sandbox `allowWrite` entry nor `excludedCommands` overrides them, so with the option on `init` drops the two `.git` edit rules. Shell access to `.git` stays with `pre-bash` and edit-tool access with `pre-edit`, which fails closed (`onFailure: "block"`); the post-tool check covers selected Git metadata, not the index, refs or objects. Claude Code's sandbox keeps its own protection of Git hooks and configuration ([protected paths](https://code.claude.com/docs/en/sandboxing#protected-paths)). Turning the option off restores the rules.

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
- **A different temporary directory.** Claude Code points `TMPDIR` of sandboxed commands at `/tmp/claude-<uid>` (or `CLAUDE_CODE_TMPDIR`). With the Claude Code sandbox on, Stop in a Claude Code session also looks for [verification receipts](verify.md#local-verification-receipts) there, in a directory that belongs to you and that nobody else can write, so a sandboxed `od-harness verify` still saves a Stop check.

## Turn it off

Set `hooks.sandbox` to `false` (or remove it) and run `od-harness init`. `init` removes what `.harness/sandbox.generated.json` lists, restores the switch values it replaced and the `.git` edit rules, removes its block from `.codex/config.toml` (and the file, if `init` created it and nothing else is left) and deletes the record. Settings you wrote yourself stay.

For one session only, without changing the repository: Claude Code's `/sandbox` command, or `codex --sandbox <mode>`.
