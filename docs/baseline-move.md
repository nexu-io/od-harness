# od-harness baseline move

Baselines are keyed by file path. When a file with frozen debt moves, its entries name a path that no longer exists, and the debt shows up again at the new path: Oxlint reports the violations, `od-harness size` reports the file as over budget, and `od-harness ratchet` rejects entries for paths the base does not have. `od-harness baseline move` takes the entries along with the files.

```text
od-harness baseline move <from> <to> [--suppressions <path>]
```

`<from>` and `<to>` are a file or a directory, relative to the directory od-harness runs in (the repository root), spelled like the baseline keys. `<to>` is the new path of `<from>`, not its new parent directory.

## Steps

```sh
git mv studio/src/motion/game packages/game/src      # 1. move the files
# fix the imports of the moved files and of their importers
pnpm exec od-harness baseline move studio/src/motion/game packages/game/src   # 2. move the entries
pnpm exec oxlint && pnpm exec od-harness size         # 3. both pass again
git add -A && git commit                              # 4. one change: files, baselines, .harness/moves.json
```

The command:

1. finds every entry under `<from>` in `oxlint-suppressions.json` and `.harness/size-baseline.json` and renames it to the same place under `<to>`;
2. refuses, and writes nothing, when an old path still exists (move the files first: debt never moves to a file while the old one stays), when a new path does not exist, or when a new path already has entries of its own (a move never merges debt into a file);
3. checks that every rule's total in `oxlint-suppressions.json` and the sum of frozen lines in the size baseline are unchanged; the frozen line count of a file moves with it;
4. writes `oxlint-suppressions.json` the way Oxlint writes it (sorted, so `oxlint --prune-suppressions` leaves it unchanged) and the size baseline the way `od-harness size` writes it;
5. records the move in `.harness/moves.json`:

```json
{ "moves": [{ "from": "studio/src/motion/game", "to": "packages/game/src" }] }
```

Exit codes: 0 moved, 1 refused (the message says why and what to do), 2 usage error (no baseline here, a path outside the working directory, `<to>` inside `<from>`).

## What `ratchet` accepts

`od-harness ratchet` accepts an entry for a file that the base commit does not have only as a move, and only when all of these hold:

- git sees the rename between the base and the working tree (`git diff --find-renames`, 50% similarity), or `.harness/moves.json` declares the move in this change (a declaration the base already has does not count again);
- the old path had an entry in the same baseline at the base, and no longer exists;
- the moved entry is not larger than the old one, for every rule (suppressions) or in lines (size baseline);
- each old entry moves to one new file only.

Every rule's total must not grow, as for any change. Anything else is still a new file in the baseline and fails. The declaration in `.harness/moves.json` is for moves git does not recognise, such as a file that was also heavily edited; it is the one case where the content is not compared, so it rests on the owner's review.

After `baseline move`, `od-harness size` judges a moved file that is over budget by its entry under the new path.

## Review

A baseline move is reviewed by the platform owner, as the harness plan requires. Give the owner `.harness/moves.json` in CODEOWNERS (as `.harness/config.json`); in a repository whose CODEOWNERS already covers every path (`* @owner`), every change is owner-reviewed anyway. The baselines themselves stay outside CODEOWNERS, so that changes that only shrink them need no owner.

## More baseline kinds

The command handles each baseline kind through one loader that lists its entry paths, renames them, and reports the totals a move must keep (`src/cli/baseline-move.ts`). A future kind, for example per-file stylelint counts, adds a loader there and a matching check in `ratchet`; the command, its refusals and `.harness/moves.json` stay the same.
