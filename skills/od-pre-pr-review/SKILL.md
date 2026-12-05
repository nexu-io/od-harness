---
name: od-pre-pr-review
description: Review an OpenDesign change before opening a pull request. Run local gates, fix findings, check the diff for issues the gates cannot detect, and draft an English PR body with verification evidence.
---

# Pre-PR review

From the repository root, use the root `AGENTS.md` routing table to read the instructions for every affected directory. Review the whole change against the PR base, including your local edits. Run the installed harness and Oxlint binaries with `pnpm exec` in pnpm repositories or `npx --no-install` in npm repositories.

## Run the local gates

After A4-2 merges and the repository installs a version with these commands, run `od-harness verify --quick` after edits for fast feedback. Before opening the PR, run `od-harness verify --json` in default mode to get the full findings and run the configured affected tests. Use `--base <ref>` when the configured base differs from the PR target. Replace `<ref>` with the actual local ref or commit for that target.

Until A4-2 is available, run `oxlint --deny-warnings`, `od-harness size`, and `od-harness ratchet --base <ref>` for the enabled gates. Use the same base for `od-harness clones --base <ref>` and `od-harness unused --base <ref>` where enabled. Run the repository's configured typecheck, affected tests, and other checks required for the change.

For each failure, identify the reported rule and location, follow the fix and docs, then rerun the failed check. If the underlying issue warrants an exemption, use the documented mechanism and get code owner review for gate configuration changes. Fix new violations in code and keep inline disables and new debt out of the diff.

- **A file or directory with frozen debt moved.** Run `git mv <from> <to>`, or stage both paths with `git add -- <from> <to>` if already moved. Fix the imports, then run `od-harness baseline move <from> <to>` before committing. Use the actual old and new paths relative to the root. Include the migrated entries with the rename. If Git cannot pair the files, treat the old one as deleted and fix the new file's violations.
- **Existing lint violations were removed.** Run `oxlint --prune-suppressions` with the repository's lint configuration to shrink the existing lint baseline.
- **A frozen file shrank or was deleted.** Run `od-harness size --update` to tighten the existing size baseline. For deleted files in the lint baseline, also run `oxlint --prune-suppressions`.
- **A file exceeds its size budget.** Split it by responsibility or move code into an existing module, then rerun `od-harness size`.
- **New duplicated code.** Find an existing implementation or extract a shared function and use it at both call sites. For a legitimate generated or vendored path, use the owner-reviewed `clones.ignore` setting.
- **Unused file, export, or dependency.** Remove it or connect it to its real caller. For a real entry point the tool cannot see, declare it in the owner-reviewed Knip configuration.

Rerun the full local review checks once the findings are resolved. Record checks that could not run and their blockers. CI decides whether the change can merge.

## Review what the gates cannot tell you

- Check the repository's capability index when one is available. Search for existing implementations and reuse them where they fit.
- Check that each change belongs in the owning package or directory and uses its public interfaces and registries.
- Trace user-visible values to their source. Keep fixtures in tests and show appropriate loading, empty, and error states for real data.
- Check that callers handle or surface failures. Check that changed user-facing copy uses i18n keys present in every supported locale.
- Default to no comments. Keep a single line explaining why only when code cannot express an external constraint, an upstream workaround with a link, or an invariant. Remove comments that repeat code, narrate steps, describe the change, leave a TODO without an issue, contain commented-out code, or repeat the signature in JSDoc. Put change explanations in the commit message.

## Draft the PR body

Use the repository's PR template and write in English. Summarize the behavior and scope, the checks run and their results, any unresolved findings, and the change in file-size budget or frozen lint counts. Explain any frozen entries that moved and confirm that the move preserved their limits. Include the **Feature intake** section where applicable. Get authorization before pushing, opening the PR, or merging.
