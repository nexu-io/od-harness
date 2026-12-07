# OS sandbox for shell commands (opt-in)

The `pre-bash` hook reads a shell command before it runs. It cannot see every way a program writes a file: a script file, a build tool or a runtime string can write a protected path the hook did not model ([Known limits](hooks.md#known-limits)). Post-tool and Stop hash checks catch such a write afterwards, and CI can catch it before merge, depending on the gates the repository runs, the code owners of the path and the branch rules.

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

`init` derives the sandbox paths from the D-class patterns in the hook (`D_CLASS_PATTERNS`) and the repository's `hooks.denyFiles`. There is no second list to maintain: a new D-class path reaches the sandbox with the next `init`. `denyFiles` entries are written relative to the repository root (`./policies/x.json` becomes `policies/x.json`); the repository root itself, entries outside the repository, drive-letter and UNC paths, and paths under `.git` (in any letter case) are left to the hooks. `od-harness init --check` reports sandbox settings that no longer match the option.

| Agent       | What `init` merges into the existing configuration                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code | The `sandbox` key of `.claude/settings.json`: `enabled: true`, `allowUnsandboxedCommands: false`, and the D-class paths added to `filesystem.denyWrite`, after a marker entry `./.od-harness-sandbox-preset-<digest>`. Every name of that form (`.od-harness-sandbox-preset-` and 16 lowercase hex digits) is reserved: `init` leaves such `denyFiles` entries out of the Claude Code list, and a file named like the current marker is write-protected. Your other sandbox settings stay. It also drops the `Edit(/.git)` and `Edit(/.git/**)` deny rules (see [Git metadata](#git-metadata)). [Claude Code sandboxing](https://code.claude.com/docs/en/sandboxing) |
| Codex       | A block at the top of `.codex/config.toml`, between `# od-harness:begin sandbox` and `# od-harness:end sandbox` lines: a permission profile `od-harness` that extends `:workspace` and makes the D-class paths read-only, and `default_permissions = "od-harness"` unless the file already sets `default_permissions` or `sandbox_mode` or defines its own profiles (a default the block already supplies stays when you add profiles later). A `# digest` line in the block ties it to the record. The rest of the file stays byte for byte. [Codex permissions](https://developers.openai.com/codex/permissions)                                                   |
| Antigravity | Nothing. Antigravity 1.5.25 reads permission rules only from the user's global settings or the `--settings` flag of a session; a repository cannot ship them. The hooks remain the only control.                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

`init` records what it added and the switch values it replaced in `.harness/sandbox.generated.json`. Commit it with the other generated files; it is G-class, like the settings, so give it the same code owner. Turning the option off removes exactly what the record lists and restores the switches; settings you wrote yourself, including paths that were already in `denyWrite`, stay in effect. (An empty `sandbox` object, `filesystem` object or `denyWrite` list may be dropped, and Claude Code settings are written with LF line endings.)

The record and the generated settings must agree. `init` checks the record's version and field types. The Claude Code marker entry carries a digest of the Claude part of the record, and the Codex block's `# digest` line a digest of the Codex part and of the block's lines, so a record from another commit or a hand edit inside the block does not match. A missing, malformed or mismatched record (for example after a merge that took the settings from one branch and the record from another, or a run of `init` that stopped between two files) stops `init`: it does not guess which entries were yours. Restore the record and the settings from the same commit, or remove what the option added by hand.

`init` checks before it writes. It stops with an error, and writes nothing, when any of these holds:

- With `"claude"` in the option: `.claude/settings.json` or `.claude/settings.local.json` sets `disableAllHooks` (the hooks guard `.git` once its edit rules are gone). In a linked worktree `init` also checks the main checkout's `.claude/settings.local.json`, which Claude Code reads there ([where the local file lives](https://code.claude.com/docs/en/settings#where-claude-code-keeps-the-local-file-in-a-git-repository)). Without `"claude"`, `disableAllHooks` in `.claude/settings.json` is reported after the other files are written, as before this option.
- With `"claude"` in the option: the `sandbox` key is not an object, or its `enabled` or `allowUnsandboxedCommands` is not `true` or `false`.
- With `"codex"` in the option: the text below the od-harness block (or the whole file, before the block exists) is not valid TOML, the file with the block added would not be valid TOML, or the text below the block already defines a `permissions.od-harness` profile, or has a `[permissions]` table that the block's keys would collide with (write it as dotted keys, `permissions.<name>.<key> = ...`, instead). Rename such a profile, and the `default_permissions` or `extends` that name it, to a name of your own below the block. Whether the option is on or off: the text below an existing block is not valid TOML, or the file has an od-harness block with edits inside it, including new keys or paths of the `od-harness` profile; add those to a profile of your own instead.
- The record does not match the settings (see above), or, just before the first write, a generated configuration file that `init` is about to replace or remove differs from what `init` read. (A file that already matched and is not rewritten keeps any later edit.)

Once it starts writing, a run can stop part way. Just before it replaces or removes `.claude/settings.json`, `.codex/config.toml`, the record and the other generated configuration files, `init` reads the file again; a file saved after `init` read it is left as it is, and `init` stops there with an error, before the record, which always goes last. Files written earlier in that run stay written, and the next `init` reports what no longer matches; restore them from version control. The bundled skill copies are not checked this way: `init` overwrites them as before. A save in the instant between that last read and the write is not detected. A run killed halfway is caught by the next `init` when it left settings that do not match the record (the digests or a missing record show it); otherwise the next `init --check` reports the files it did not finish, and `init` completes them.

Turning the option off stops in the same way while the text below the Codex block still needs the block: it sets `default_permissions = "od-harness"`, defines `permissions.od-harness` keys, has a profile that `extends = "od-harness"`, or defines profiles of its own while the block supplied the default (and sets no `sandbox_mode`). Without the block Codex would refuse to load the file. Make your own profile self-contained and choose it with `default_permissions` first.

`init` notes, without stopping, a local settings file that sets `sandbox.enabled: false`: that checkout runs without the sandbox, with the hooks. A `filesystem.disabled` key in `.claude/settings.json` is kept as it is; Claude Code accepts that key only from user, managed or command-line settings ([which settings can disable it](https://code.claude.com/docs/en/sandboxing#which-settings-can-disable-it)).

Which profile Codex uses:

- When `init` first adds the block to a file that already sets `default_permissions` (to anything but `od-harness`) or `sandbox_mode`, or defines profiles of its own, it keeps that choice in the project file and says so: the project file does not select the `od-harness` profile. The session's permissions stay as they were unless the chosen profile reaches `od-harness` some other way: a profile that `extends = "od-harness"` (`init` notes those in the project file), or a personal `default_permissions = "od-harness"`. Those then get the block's definition: the `:workspace` base and read-only D-class paths, merged with any rules your personal settings or the profile itself add. To keep a project read-only, choose the built-in `:read-only` in the project file. A profile of your own that extends `:read-only` is read-only only if no rule merged into it (from the project or your personal settings) grants a write.
- When the block already supplies `default_permissions = "od-harness"`, it keeps doing so on later runs, also after you add profiles of your own. Adding a profile, even a read-only one, does not change the session's permissions; choosing it with `default_permissions` does.
- When the file sets `default_permissions = "od-harness"` itself, before or after `init`, Codex uses the profile the block defines: the `:workspace` base with the D-class paths read-only. `init` notes this. The project's definition takes precedence over an `od-harness` profile in your personal Codex settings: its base (`:workspace`) and the keys it sets win, and personal keys it does not set stay, and `default_permissions` takes precedence over `sandbox_mode`, so a project that relied on either to run read-only can gain workspace writes, depending on the merged filesystem rules. Choose `:read-only` or a read-only profile of your own instead to keep it read-only.

A root key such as `default_permissions` belongs above the first table header (`[...]`) of your text below the block. To switch from the block's default to a profile of your own, add `default_permissions = "<name>"` there and run `od-harness init` before you start Codex: until `init` drops the block's own `default_permissions` line, the file has the key twice and Codex refuses to load it. Instead of using the `od-harness` profile, you can also add the D-class paths from the block to your own profile. A file that selects `od-harness` itself cannot turn the option off until it selects another profile (see above).

`.claude/settings.json` and `.codex/config.toml` are [G-class](hooks.md#g-class-edit-tools-ask-on-claude-code-allow-with-notice-on-codex--antigravity-shell-writes-deny-on-all-agents): the hooks deny shell writes to them, and an edit asks on Claude Code and carries a notice elsewhere. Give them a code owner.

`allowUnsandboxedCommands: false` matters: with the default, Claude Code may retry a refused command outside the sandbox, and in auto-accept or bypass modes nobody sees that retry.

When `init` sets `default_permissions`, the profile becomes this project's default for everyone who trusts it: workspace writes (the `:workspace` base) except the D-class paths. If you run Codex read-only by default, this project's sessions get workspace writes instead; leave `"codex"` out of the option, set your own `default_permissions` in the file, or start Codex with `--sandbox read-only`.

## What it does not cover

- **Git metadata.** The preset adds no `.git` paths (see below); the hooks keep guarding it. What a sandboxed command may write there is up to the agent: Claude Code's sandbox allows Git's own writes but keeps Git hooks and configuration read-only, and Codex keeps `.git` read-only in a workspace-write sandbox.
- **Wildcards.** `init` expands the built-in `od-*` skill folders to the bundled skills. Other wildcard patterns (`.agents/rules/od-*.md`, nested `node_modules` installs, the pnpm store copy under `node_modules/.pnpm/`, wildcard `denyFiles`) stay with the hooks where the sandbox cannot express them: Codex accepts a read-only rule only for an exact path or a path ending in `/**`, so `init` leaves them out there, and Claude Code on Linux and WSL2 reads them literally ([wildcards in sandbox paths](https://code.claude.com/docs/en/settings-reference#where-wildcards-work-in-sandbox-paths)). Claude Code on macOS applies them.
- **Codex sandbox flags.** A `--sandbox` flag replaces the permission profile for that session, as does a `sandbox_mode` setting when no `default_permissions` is set, and Codex reads the project's `.codex/config.toml` only in a trusted project. Codex also keeps `.git` and `.agents` read-only by default in a workspace-write sandbox.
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

Set `hooks.sandbox` to `false` (or remove it) and run `od-harness init`. `init` checks that nothing outside its block still uses the `od-harness` profile, then removes what `.harness/sandbox.generated.json` lists, restores the switch values it replaced and the `.git` edit rules, removes its block from `.codex/config.toml` (and the file, if `init` created it and nothing else is left) and deletes the record. Settings you wrote yourself stay in effect.

Upgrading from a pre-release of this option (a record without `version` or with `version: 1`, or no record at all next to a `sandbox` key or Codex block that a pre-release wrote): turn the option off with the version that wrote it, then upgrade and turn it on again. If you had sandbox settings of your own before, check them against version control afterwards.

For one session only, without changing the repository: Claude Code's `/sandbox` command, or `codex --sandbox <mode>`.
