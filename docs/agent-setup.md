# Set up the agent harness

Pin `@opendesignai/harness` to an exact registry version in the repository, commit the npm or pnpm lockfile, and install the dependencies with `npm ci` or `pnpm install --frozen-lockfile`. Run `od-harness init` from the repository root through `npm exec -- od-harness init` or `pnpm exec od-harness init`.

Declare the dependency as `@opendesignai/harness` in `package.json` so the launchers and `doctor` can find the installation.

Review and commit `.claude/settings.json`, `.codex/hooks.json`, `.codex/rules/od-harness.rules`, `.agents/hooks.json`, `CLAUDE.md`, and `.gitattributes`. Keep shared instructions in `AGENTS.md`, which the generated `CLAUDE.md` imports. `init` merges Claude Code hooks and deny rules with existing settings. It regenerates the other agents' hook files and the harness rules file. Put repository-specific Codex rules in a separate `.rules` file.

Commit the bundled skills that `init` writes to `.agents/skills/od-*/`, including their references. The identical `.claude/skills/od-*/SKILL.md` copies link to those references from the repository root. Use `od-harness agents sync` to refresh the managed `AGENTS.md` block and `CLAUDE.md` stubs.

Give each generated path an owner in CODEOWNERS. `od-harness init --check` checks the generated configuration and skill files, the last matching CODEOWNERS rule for each generated file, and the harness pin and registry resolution. It reads files without writing them.

To also run shell commands in Claude Code's or Codex's OS sandbox with the D-class paths read-only, set `hooks.sandbox` in `.harness/config.json` before `init`. It is off by default; see [the sandbox page](sandbox.md) for the cost and how to turn it off.

If either command reports `disableAllHooks`, remove the setting from each reported file and run `od-harness doctor` to check whether the hooks are active.

An explicit `disableAllHooks` boolean in `.claude/settings.local.json` decides. Otherwise, `true` in either the shared `.claude/settings.json` or the user file (`~/.claude/settings.json` or `$CLAUDE_CONFIG_DIR/settings.json`) disables hooks. Doctor lists both files if both disable hooks and ignores missing, unreadable or malformed files.

This behavior was checked with `claude --init-only` on [2.1.353](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#21353) and 2.1.355. In 2.1.346, a shared `false` could override a user `true`. Doctor does not check the Claude Code version, managed settings, command-line overrides or Claude workspace trust. User settings do not affect `init --check` or `verify`.

## Trust each checkout

- **Claude Code.** Start `claude` from the repository root and accept the workspace trust prompt after reviewing the repository. Claude Code loads the committed `.claude/settings.json` from the launch directory, so starting in a subdirectory leaves the project hooks and deny rules inactive.
- **Codex.** Start `codex` in the checkout and trust the project. Open `/hooks`, review each repository hook, and trust it. If a hook definition changes or you create a new clone, recheck trust with `od-harness doctor` and review any pending entries in `/hooks`.
- **Antigravity CLI.** Start `agy` in the workspace and approve folder trust when prompted. Use `/hooks` to check that the `od-harness` hooks from `.agents/hooks.json` are active.

`od-harness doctor` checks the package under the repository's `node_modules` against the declared version. It reads project configuration and hook trust from the local Codex app-server. It starts no agent session and changes no trust settings.

Doctor reports the repository's `hooks.mode` (default `enforce`). The project where the session starts determines the mode. Doctor, `doctor --upgrade` and `init --check` also warn about unknown top-level or `hooks.*` keys in `.harness/config.json`, such as `hooks.denyDeepPackageScript` for `hooks.denyDeepPackageScripts`. The warning does not change the exit code, and hooks keep ignoring such keys so that an older installation or a linked worktree still runs. For a read-only migration check without a Codex trust requirement, including adopt-only repositories, see [doctor --upgrade](upgrading.md).

Ordinary doctor then lists each guardrail in three states, `configured / active / exercised`:

- **configured**: the repository asks for it. A hook set counts when every hook `init` generates is in the agent's settings file unchanged, in its event and with its matcher; otherwise doctor says how many match.
- **active**: it will run on this machine. Hooks need the package installed at the declared version, Codex hooks also need trust, and Claude Code hooks are off when the effective `disableAllHooks` value is `true`. Stop-based guardrails need an active Stop hook. `unknown` means doctor cannot tell, for example when Codex cannot be inspected; the OS sandbox is always `unknown` here (`init --check` verifies its settings).
- **exercised**: how often it ran here in the last 14 days, from the local decision log (pre-tool decisions, independent reviews, watched-file notices) and from session state (Stop checks run or reused). `unknown` when the decision log is off (`OD_HARNESS_HOOK_LOG=0`) or unreadable, and for guardrails nothing records locally: the OS sandbox and CI.

The list is informational. Only the installation and Codex trust checks above set the exit code.

The repository's CI gates determine merge eligibility. Keep root `AGENTS.md` within 12,288 bytes, each instruction file within 24,000 bytes, and each instruction chain within 28,672 bytes.
