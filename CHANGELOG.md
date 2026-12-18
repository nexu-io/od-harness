# Changelog

## Unreleased

- Hook decisions for `denyDeepPackageScripts` depth violations now use `script-depth-deny` in logs and full-mode command samples. `od-harness hooks report` keeps these decisions under `opaque-deny` in group counts and rule rankings.
- Codex PreToolUse rejects Claude Code's `NotebookEdit` tool name on both Pre routes.
