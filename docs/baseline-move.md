# od-harness baseline move

Use this command when a moved file has entries in `oxlint-suppressions.json`. It rewrites those entries and preserves each rule total. Size follows eligible Git renames automatically. A size-only move needs only the staged rename. [Size](size.md#moves-and-splits)

```text
od-harness baseline move <from> <to> [--suppressions <path>] [--base <ref>]
```

`<from>` and `<to>` are a file or a directory, relative to the directory od-harness runs in (the repository root), spelled like the baseline keys. `<to>` is the new path of `<from>`, not its new parent directory.

## Steps

```sh
git mv studio/src/motion/game packages/game/src      # 1. move the files (staged)
# fix the imports of the moved files and of their importers
pnpm exec od-harness baseline move studio/src/motion/game packages/game/src   # 2. move the entries
pnpm exec oxlint && pnpm exec od-harness size         # 3. both pass again
git add -A && git commit                              # 4. one change: the files and lint suppressions
```

The command:

1. finds every entry under `<from>` in `oxlint-suppressions.json` and renames it to the same place under `<to>`;
2. refuses, and writes nothing, when an old path still exists (move the files first: debt never moves to a file while the old one stays), when a new path does not exist, when a new path already has entries of its own (a move never merges debt into a file), or when git does not see a new file as a rename of its old one (step 3);
3. checks that every new file is its old file moved, with the condition `ratchet` applies: `git diff -M30% -l0 <ref>` must pair each new file with its old one, over the whole change (git's default 50% similarity lowered to 30%; `-l0` lifts the limit on the number of files git compares, `diff.renameLimit`). `<ref>` is `--base`, by default `HEAD`, so the move must be staged (`git mv`, or `git add` of both paths) and not yet committed; untracked files are not compared. A new file that keeps less than 30% of the old content, or that git pairs with another old file, is not this move: the old debt is gone with the old file, so prune its entries (`oxlint --prune-suppressions`) and fix the violations of the new file, or split it;
4. checks that every rule's total in `oxlint-suppressions.json` stays unchanged;
5. writes `oxlint-suppressions.json` the way Oxlint writes it (sorted, so `oxlint --prune-suppressions` leaves it unchanged). It writes no other file: there is no record of the move besides the renamed entries.

`--base <ref>` checks a move that is committed already against the commit before it (for example `--base origin/main`). It is a pre-check only: the gate is `ratchet` against the PR base, which applies the same condition to the whole change.

If the suppressions file is absent or has no entries under `<from>`, the command prints one line and exits successfully without writing anything. If the file exists, check the spelling of `<from>` against its keys. The CI ratchet still reports entries left at old paths.

Exit code 0 means entries moved or there was nothing to move. Exit code 1 means a move was refused, and the message says why and what to do. Exit code 2 means a usage or environment error, such as a path outside the working directory, `<to>` inside `<from>`, or an unknown `--base`.

Paths are compared with their exact spelling, so a case-only rename (`old.ts` → `Old.ts`) works on file systems that ignore case too.

## What `ratchet` accepts

`od-harness ratchet` accepts an entry for a file that the base commit does not have only as a move, and only when all of these hold:

- git sees the rename between the base and the working tree: `git diff -M30% -l0 <base>` over the whole change, so a file that was moved and also edited counts while it keeps at least 30% of its content, however many files the change moves;
- the old path had an entry in the same baseline at the base, and no longer exists (spelled exactly so);
- the moved entry is not larger than the old one, for every suppressed rule;
- each old entry moves to one new file only.

Every rule's total must not grow, as for any change. Anything else is still a new file in the baseline and fails: deleting a file with debt and adding an unrelated one is not a move, also not with the owner's approval, and no file in the change can declare one. In the trial directory moves on openmotion and opengame, all 30 and 47 moved entries followed a rename git saw.

The 30% threshold: an unrelated file stays near 0%, even one with the same name or the same number of lines; a rewrite that keeps 14 of 40 lines is at 34%.

## Review

A baseline move is reviewed with the change that makes it. No file of its own records the move: `ratchet` accepts moved entries only for renames git sees, whatever a reviewer approves, and lists each one in its output (`baseline entry moved from …`). In a repository whose CODEOWNERS covers every path (`* @owner`), the platform owner reviews it like any other change. The baselines themselves stay outside CODEOWNERS otherwise, so that changes that only shrink them need no owner.
