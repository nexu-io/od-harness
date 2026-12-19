# od-harness unused

No new unused files, exports or dependencies. `od-harness unused --base <ref>` runs [knip](https://knip.dev) on the working tree and on the base commit and fails on findings the base does not have. Existing findings are tolerated; there is no baseline file.

The reusable workflow passes `HARNESS_BASE_REF` (the event base) to standalone `unused` by default. With [`resolve-comparison-base: true`](verify.md#choosing-a-base-in-ci), it passes `HARNESS_COMPARISON_BASE` instead. Extra commands can read the original event SHA in both `HARNESS_EVENT_BASE_REF` and `HARNESS_BASE_REF`.

Only projects running `unused` need the optional peer `knip`. Install exactly 6.50.0 with `pnpm add -D -E knip@6.50.0` or `npm install -D -E knip@6.50.0` and commit the lockfile. A missing or incompatible version exits 2, including in `verify`. If your scripts use another version, see [the alias instructions](#using-another-knip-version) first.

```text
od-harness unused --base <ref>
```

Exit codes: 0 nothing new, 1 new findings (or a new tag that hides an export, below), 2 usage or environment error (an unknown ref, no `package.json`, knip failed or printed no report).

In CI, a self-reference such as `--base HEAD` exits 2. The standalone command compares the supplied commit directly, even on a branch push. For example, pass `--base origin/main` to check the whole topic branch. Under [verify --ci](verify.md#choosing-a-base-in-ci), a branch push uses the event’s previous tip. Local runs can use `--base HEAD` to check uncommitted edits.

## What counts

| knip issue type                                               | Reported as       |
| ------------------------------------------------------------- | ----------------- |
| `files`                                                       | unused file       |
| `exports`                                                     | unused export     |
| `dependencies`, `devDependencies`, `optionalPeerDependencies` | unused dependency |

Unused types, enum members, unlisted or unresolved imports and duplicate exports are not checked. These are the issue types of the maintainability report openmotion and opengame ran before, plus unused `devDependencies`, which knip reports in a field of its own.

A finding is identified by its type, its file (relative to the directory od-harness runs in) and its name; line numbers do not matter. A finding is new when the working tree has it more often than the base. Before comparing, every base finding of a file that git sees as renamed (`git diff --find-renames <base>`) moves to the new path, so moving a file or a directory keeps its findings. Locally, stage a move (`git mv` or `git add`) so that git sees it.

New findings are also those a change causes elsewhere: deleting the last import of an export makes that export a new unused export. Moving an unused export that the base already has into another file (not a file git sees as renamed) makes it new as well, since it is identified by its file: delete it instead of moving it.

### Tags that hide exports

knip never reports an export whose comment has `@public`, `@beta` or `@alias` (knip's `isAlwaysIgnored`; no option turns it off). knip reads these tags in block comments, `/* … */` as well as `/** … */`, and in line comments on a line of their own (`// @public`, also indented); a line comment after code on its line does not count. Comments with only spaces, tabs and line breaks between them form a group, and a tag in any of them applies to the code that follows the group. Such a tag would take a new export out of this gate without review, so `od-harness unused` fails when the change adds or edits, in a JavaScript or TypeScript file:

- a comment with one of these tags, or
- the declaration such a comment documents: every line from the tagged comment to the line where the code after its group starts, up to the closing brace of a multi-line `export { … }` list. This catches a new export put under an existing tag, also with another comment in between.

Only comments count. od-harness finds them with the parser knip reads the tags with (oxc-parser, at the version knip depends on), so `/**` or `//` in a string, a template literal, a regular expression or JSX text opens no comment: a glob such as `"src/**"` or test data that holds `/** @public */` is not a tag.

Only files with the extensions `.js`, `.jsx`, `.mjs`, `.cjs`, `.ts`, `.tsx`, `.mts` and `.cts` are checked. Their changed lines come from `git diff --text <base>`, so a `-diff` or `binary` attribute in `.gitattributes` does not hide them. knip also reads tags in the scripts of files it compiles, such as `.vue` components in a repository that depends on Vue; a tag in such a file is not caught.

Tagged exports the change does not touch are left alone. Other tags do not hide an export in od-harness's run (knip 6.50.0: `@internal` outside production mode, `@knipignore`, `@lintignore`); a `tags` entry in the knip configuration that excludes a tag is an exemption like any other, reviewed by the owner.

### Files that .gitignore excludes

knip does not analyse files that `.gitignore` excludes, also tracked ones (`git add -f`), so a file the change adds or edits there, or an existing file the change newly ignores, would escape the gate. `od-harness unused` lists the tracked JavaScript and TypeScript files that ignore rules exclude (`git ls-files --cached --ignored --exclude-standard`, which also reads `.git/info/exclude` and `core.excludesFile` locally) and fails when the change adds or edits one of them, or edits a `.gitignore` file anywhere in the repository. Fix: change the rule so it no longer matches the file, or add a `!path` exception after it, so knip analyses the file. A rule that excludes a parent directory (`dir/`) cannot be undone with `!path`, because git does not look inside an excluded directory: exclude its contents instead (`dir/*`), then add `!dir/file`. A file knip must not analyse is then excluded in the knip configuration (`ignore`, or `entry` if it runs on its own), which the owner reviews. The knip configuration alone does not exempt a file that `.gitignore` excludes: this check reads only the ignore rules, so the rule has to change as well.

## Configuration

knip runs with the repository's own configuration (`knip.json`, `knip.jsonc`, `.knip.json`, `.knip.jsonc`, `knip.ts`, `knip.js`, `knip.config.ts`, `knip.config.js` or `package.json#knip`) in the directory od-harness runs in; without one, knip's defaults apply.

Both sides run with the working tree's configuration: od-harness copies the configuration files into the base checkout (and the `knip` field of `package.json`), so only code changes count. The change that adds the knip configuration (for example the adoption change) does not turn every existing finding into a new one, and a configuration change neither creates nor hides findings by itself. A `knip.ts` that imports other local files is copied alone.

The knip configuration is where exemptions live, so it belongs to the platform owner in CODEOWNERS.

## How the base is analysed

The base commit is written to a temporary directory with a temporary git index (`git read-tree` and `git checkout-index`; the repository and its index are not touched, no hooks run, Git LFS objects stay pointers). Every directory that holds a tracked `package.json` and has `node_modules` in the working tree gets a link to it, so knip resolves packages and loads plugin configurations (Vite, Vitest, …) at the base with the dependencies CI installed for the head. knip needs those dependencies: without `node_modules` in the working tree, it cannot load such configuration files and fails (exit 2, "install the dependencies first"). In `gates.yml` the install step comes first.

When knip fails on the base with the head's dependencies, typically because the change removed a package that a configuration file of the base imports (a Vite plugin), od-harness removes the links and installs the base's own dependencies in the checkout from its lockfile, as the maintainability report's CI did with `npm ci --prefix <base dir>`: the nearest `pnpm-lock.yaml` (`pnpm install --frozen-lockfile --ignore-scripts`) or `package-lock.json` (`npm ci --ignore-scripts --no-audit --no-fund`) from the working directory up to the repository root. Then knip runs on the base once more, and the output says so. This fallback needs the network and takes as long as a frozen install of the base (about 2 s for a small project with a warm npm cache; a large repository takes as long as its CI install); it only runs when the first attempt failed. If the base still cannot be analysed, or has no lockfile, `unused` stops with exit 2 and says which: the knip configuration of the change is applied to the base too, so a configuration change the base cannot satisfy belongs in a change of its own.

## How to fix a failure

The report lists the new findings per type, with a fix and the exemption for each:

- **Unused file**: import it where it is needed, or delete it. A file that runs on its own (a script, a worker, a configuration) is an entry point: add it to `entry` in the knip configuration (owner review).
- **Unused export**: delete the export, or the code, if nothing needs it, or import it where it is meant to be used. Do not export code for later. An export used where knip cannot see it goes into the knip configuration (`entry`, `ignore`, `ignoreExportsUsedInFile`), reviewed by the owner.
- **Tag that hides an export** (`@public`, `@beta`, `@alias`): remove the tag, then treat the export as above. These tags are not an exemption; the knip configuration is.
- **Tracked file that `.gitignore` excludes**: change the rule so it no longer matches the file, or add a `!path` exception (for a file in an excluded directory, exclude `dir/*` instead of `dir/`, then add `!dir/file`); then, if knip must not analyse the file, exclude it in the knip configuration. The knip configuration alone is not enough while `.gitignore` still excludes the file.
- **Unused dependency**: remove it from `package.json` and the lockfile, or import it. A dependency used where knip cannot see it goes into `ignoreDependencies` (owner review).

## Using another knip version

The optional peer range allows a project to keep its own knip when the gate is off. When the gate runs, od-harness checks the exact tool version and uses the same executable for the working tree and the base, even after a fallback install. The harness pins oxc-parser to the version tested with knip because both read the comments that hide exports.

If your project needs a different knip **and** runs `unused`, keep the existing dependency and add a separate devDependency named `od-harness-knip` in the package where you run the gate.

```sh
pnpm add -D -E od-harness-knip@npm:knip@6.50.0
# or npm install -D -E od-harness-knip@npm:knip@6.50.0
```

- Both packages expose a binary called `knip`. To keep your scripts on your own version, invoke its entry directly, for example `node node_modules/knip/bin/knip.js` for knip 6. Check the bin path in your version's manifest.
- The gate always uses the declared alias, even when the regular knip peer is present. A missing or mismatched alias exits 2. If knip reports the alias as unused, include `"od-harness-knip"` in the owner-reviewed `ignoreDependencies` list. Commit the configuration and lockfile with the alias.
