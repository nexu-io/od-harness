// od-harness ratchet --base <ref> compares the baselines oxlint-suppressions.json
// and .harness/size-baseline.json in the working tree with the same files at the base ref. A
// baseline that the base does not have may only appear in the adoption change, which adds the
// harness to package.json. Entries may follow a moved file (`od-harness baseline move`) only when
// git sees the rename at 30% similarity or more (`git diff -M30% -l0 <base>`). For local runs,
// `--merge-base <ref>` compares with `git merge-base HEAD <ref>` instead, and skips the check when
// there is none.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import semver from "semver";
import { parse as parseYaml } from "yaml";
import { HARNESS_PACKAGE, record } from "./agent-project.ts";
import { baselineLines } from "./baseline-lines.ts";
import type { Diagnostic, GateOutcome } from "./diagnostic.ts";
import {
  EnvironmentError,
  MOVE_SIMILARITY,
  UsageError,
  listFilesAt,
  mergeBase,
  movesSince,
  resolveRef,
  showFile,
} from "./git.ts";
import { resolveSpecifier } from "./harness-source.ts";
import { type RuleChanges, ruleChanges } from "./lint-config.ts";
import { existsExactly } from "./moves.ts";
import { SIZE_BASELINE, readSizeBaseline } from "./size.ts";
import { SUPPRESSIONS, parseSuppressions, totals } from "./suppressions.ts";

const RATCHET_DOCS = "https://github.com/nexu-io/od-harness/blob/main/docs/ratchet.md";
/** How an accepted move was recognised, in notes and messages. */
const RENAMED = "git sees the rename";

/** The one condition under which baseline entries follow a file to a new path. */
function seesRename(base: string): string {
  return `git sees the rename at ${MOVE_SIMILARITY}% similarity or more (\`git diff -M${MOVE_SIMILARITY}% -l0 ${base}\`)`;
}

export interface RatchetOptions {
  cwd: string;
  /** The commit to compare with (`--base`). */
  base?: string;
  /** Compare with `git merge-base HEAD <mergeBase>` instead (`--merge-base`, local runs). */
  mergeBase?: string;
  suppressions?: string;
  lintConfig?: string;
}

/** The commit to compare with, how messages name it, or why there is none. */
function baseCommit(
  options: RatchetOptions,
): { commit: string; ref: string; label: string } | { skip: string } {
  const { cwd, base, mergeBase: other } = options;
  if (base && other) throw new UsageError("use --base or --merge-base, not both");
  if (base) {
    const commit = resolveRef(cwd, base);
    return { commit, ref: base, label: `${base} (${commit.slice(0, 10)})` };
  }
  if (other) {
    const found = mergeBase(cwd, other);
    if ("skip" in found) return found;
    const ref = found.commit.slice(0, 12);
    return {
      commit: found.commit,
      ref,
      label: `the merge base with ${other} (${found.commit.slice(0, 10)})`,
    };
  }
  throw new UsageError("missing --base <ref> or --merge-base <ref>");
}

function readWorking(cwd: string, file: string): string | null {
  const abs = path.join(cwd, file);
  return existsSync(abs) ? readFileSync(abs, "utf8") : null;
}

/**
 * The harness version `package.json` (`origin` names it) depends on, or null. A file that is not
 * valid JSON fails the command: read as "no harness", it would look like an adoption or an upgrade
 * and admit what only those may.
 */
function harnessVersion(packageJson: string | null, origin: string): string | null {
  if (packageJson === null) return null;
  let pkg: Record<string, Record<string, string> | undefined>;
  try {
    pkg = JSON.parse(packageJson) as typeof pkg;
  } catch (error) {
    throw new EnvironmentError(`${origin} is not valid JSON: ${String(error)}`);
  }
  return pkg.devDependencies?.[HARNESS_PACKAGE] ?? pkg.dependencies?.[HARNESS_PACKAGE] ?? null;
}

/** The nearest pnpm-workspace.yaml from `cwd` up to the repository root, relative to `cwd`. */
function workspaceFile(cwd: string, commit?: string): string | null {
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    const file = path.join(dir, "pnpm-workspace.yaml");
    const relative = path.relative(cwd, file).split(path.sep).join("/");
    if (commit ? showFile(cwd, commit, relative) !== null : existsSync(file)) return relative;
    if (existsSync(path.join(dir, ".git")) || path.dirname(dir) === dir) return null;
  }
}

/** `text` as a literal inside a regular expression. */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The harness release a version spec names: a pnpm catalog reference (`catalog:`) with the
 * harness entries of pnpm-workspace.yaml, where the version of a catalog lives.
 */
function release(spec: string | null, workspace: string | null): string | null {
  if (spec === null || !spec.startsWith("catalog:") || workspace === null) return spec;
  const name = escapeRegExp(HARNESS_PACKAGE);
  const entry = new RegExp(`^\\s*["']?${name}["']?\\s*:\\s*["']?([^"'\\s#]+)`, "gm");
  const versions = [...workspace.matchAll(entry)].map((match) => match[1]);
  return `${spec} (pnpm-workspace.yaml: ${versions.join(", ") || "no entry"})`;
}

function parsedVersion(spec: string | null, workspace: string | null): semver.SemVer | null {
  if (!spec?.startsWith("catalog:")) return semver.parse(spec);
  if (workspace === null) return null;
  try {
    const config = record(parseYaml(workspace, { logLevel: "silent" }));
    const catalog = config?.["catalog"];
    const catalogs = record(config?.["catalogs"]);
    const defaultCatalog = catalogs?.["default"];
    if (catalog !== undefined && defaultCatalog !== undefined) return null;
    const version = resolveSpecifier(
      { catalog: catalog ?? defaultCatalog, catalogs },
      HARNESS_PACKAGE,
      spec,
    );
    return typeof version === "string" ? semver.parse(version) : null;
  } catch {
    // fail-open: an unreadable catalog supplies no comparable version.
    return null;
  }
}

export function runRatchet(options: RatchetOptions): GateOutcome & { skipped?: string } {
  const { cwd } = options;
  const found = baseCommit(options);
  if ("skip" in found)
    return { ok: true, errors: [], diagnostics: [], notes: [], skipped: found.skip };
  // `ref` names the base in commands the messages suggest; `at` describes it.
  const { commit, ref, label: at } = found;
  const suppressionsPath = options.suppressions ?? SUPPRESSIONS;
  const lintConfig = options.lintConfig ?? ".oxlintrc.json";
  const errors: string[] = [];
  const diagnostics: Diagnostic[] = [];
  const notes: string[] = [];
  const addDiagnostic = (diagnostic: Diagnostic): void => {
    diagnostics.push({ ...diagnostic, docs: RATCHET_DOCS });
  };
  const fail = (diagnostic: Diagnostic): void => {
    errors.push(`${diagnostic.file}: ${diagnostic.message} Fix: ${diagnostic.fix}`);
    addDiagnostic(diagnostic);
  };
  if (options.mergeBase) notes.push(`comparing with ${at}`);

  const harnessBefore = harnessVersion(
    showFile(cwd, commit, "package.json"),
    `package.json@${ref}`,
  );
  const harnessAfter = harnessVersion(readWorking(cwd, "package.json"), "package.json");
  // A changed harness declaration admits any new rule ID. Otherwise the lint config must turn it on.
  const workspace = workspaceFile(cwd);
  const workingWorkspace = workspace && readWorking(cwd, workspace);
  const releaseBefore = release(harnessBefore, workspace && showFile(cwd, commit, workspace));
  const releaseAfter = release(harnessAfter, workingWorkspace);
  const versionChange =
    releaseBefore === releaseAfter
      ? null
      : `${HARNESS_PACKAGE} ${releaseBefore ?? "(none)"} → ${releaseAfter ?? "(none)"}`;
  const baseWorkspace = harnessBefore?.startsWith("catalog:") ? workspaceFile(cwd, commit) : null;
  const versionBefore = parsedVersion(
    harnessBefore,
    baseWorkspace && showFile(cwd, commit, baseWorkspace),
  );
  const versionAfter = parsedVersion(harnessAfter, workingWorkspace);
  const upgrade =
    versionBefore && versionAfter && versionAfter.compare(versionBefore) > 0
      ? `${HARNESS_PACKAGE} ${versionBefore.raw} → ${versionAfter.raw}`
      : null;
  const configChanged = showFile(cwd, commit, lintConfig) !== readWorking(cwd, lintConfig);
  let changes: RuleChanges | null = null;
  const admits = (rule: string): { ok: boolean; why: string } | null => {
    if (versionChange !== null) return { ok: true, why: `${versionChange} in this change` };
    if (!configChanged) return null;
    changes ??= ruleChanges(cwd, commit, lintConfig);
    return changes.turnsOn(rule)
      ? { ok: true, why: `${lintConfig} turns it on in this change (compared ${changes.how})` }
      : {
          ok: false,
          why: `${lintConfig} changed in this change but does not turn it on (compared ${changes.how})`,
        };
  };
  // A baseline file may only be created by the adoption change: the base does not depend on the
  // harness yet and this change adds it. Upgrades and config changes do not count, so a repository
  // adopted without a baseline stays without one even if a change skips owner review.
  const adoption =
    harnessBefore === null && harnessAfter !== null
      ? `${HARNESS_PACKAGE} (none) → ${harnessAfter}`
      : null;
  const baseFiles = listFilesAt(cwd, commit);
  // Whether a baseline file that the base does not have is accepted (the adoption change). When it
  // is rejected, that one error says to delete the file, so its entries are not reported again.
  const newBaseline = (file: string, fix: string, command: string): boolean => {
    if (adoption !== null) {
      notes.push(
        `${file}: absent at ${at}; adoption change (${adoption}), comparison with the base skipped.`,
      );
      return true;
    }
    const why =
      harnessBefore === null
        ? `This change does not add it.`
        : `${at} already depends on it (${harnessBefore}): a repository that adopted the harness without this baseline never creates one, also not when it upgrades ${HARNESS_PACKAGE} or changes ${lintConfig}. Violations that an upgrade or a config change brings are fixed in that change, not frozen.`;
    const message = `is new in this change, but ${at} has no such file. A baseline may only be introduced by the adoption change, which adds ${HARNESS_PACKAGE} to package.json. ${why}`;
    const guidance = `${fix} Never run \`${command}\` to get a change through.`;
    errors.push(`${file} ${message} Fix: ${guidance}`);
    addDiagnostic({ file, kind: "new-baseline", message: `${file} ${message}`, fix: guidance });
    return false;
  };

  // A file the base does not have may take over the entries of a base file it replaces, only when
  // git sees the rename over the whole change (movesSince: MOVE_SIMILARITY, no rename limit). The
  // old path must be gone, each old entry moves at most once, and a moved entry never holds more
  // than the old one did. `claimed` is a guard that cannot fire today: git pairs each old file with
  // one new file at most (one `R` line, and movesSince keeps no copies), so no two files map to the
  // same old path. It stays so that a later source of moves cannot hand one old entry out twice.
  let moves: Map<string, string> | null = null;
  const movedFrom = (
    file: string,
    inBase: (from: string) => boolean,
    claimed: Set<string>,
    grows: (from: string) => string | null,
  ): { from: string } | { reason: string } | null => {
    if (baseFiles.has(file)) return null;
    moves ??= movesSince(cwd, commit);
    const from = moves.get(file);
    if (from === undefined) return null;
    const growth = inBase(from) ? grows(from) : null;
    const problem = !inBase(from)
      ? `${from} has no entry at ${at}`
      : existsExactly(cwd, from)
        ? `${from} still exists, so its debt stays there`
        : claimed.has(from)
          ? `the entry of ${from} already moved to another file`
          : growth !== null
            ? `it holds more than ${from} did at ${at} (${growth})`
            : null;
    if (problem !== null) return { reason: `moved from ${from} (${RENAMED}), but ${problem}` };
    claimed.add(from);
    return { from };
  };

  // 1. oxlint-suppressions.json
  const headText = readWorking(cwd, suppressionsPath);
  const baseText = showFile(cwd, commit, suppressionsPath);
  if (headText === null) {
    notes.push(`${suppressionsPath}: not present; nothing to compare.`);
  } else {
    const head = parseSuppressions(headText, suppressionsPath);
    const line = baselineLines(headText);
    for (const file of Object.keys(head)) {
      if (!existsSync(path.join(cwd, file))) {
        fail({
          file: suppressionsPath,
          line: line(file),
          kind: "stale-suppressions",
          message: `still lists ${file}, which no longer exists.`,
          fix: "run `oxlint --prune-suppressions` (or delete the entry) and commit the result. If the file was moved or renamed, run `od-harness baseline move <old path> <new path>` instead, so its debt moves with it; never re-suppress it under the new path.",
        });
      }
    }
    const rejected =
      baseText === null &&
      !newBaseline(
        suppressionsPath,
        `delete ${suppressionsPath}, run oxlint and fix what it reports.`,
        "oxlint --suppress-all",
      );
    const base =
      baseText === null ? null : parseSuppressions(baseText, `${suppressionsPath}@${ref}`, "base");
    // New files do not get a baseline, also not in the adoption change or with a new rule ID; a
    // moved file keeps the entry of the file it replaces. Every rule an entry names counts, also
    // one with count 0: Oxlint never writes that, so it is no reason to let the entry in.
    const claimed = new Set<string>();
    const added: { file: string; detail: string }[] = [];
    for (const [file, rules] of Object.entries(head)) {
      if (baseFiles.has(file) || !existsSync(path.join(cwd, file))) continue;
      const counts = Object.entries(rules);
      if (counts.length === 0) continue;
      const held = counts.map(([rule, { count }]) => `${rule} ${count}`).join(", ");
      const moved =
        base === null
          ? null
          : movedFrom(
              file,
              (from) => Object.hasOwn(base, from),
              claimed,
              (from) => {
                const over = counts
                  .map(
                    ([rule, { count }]) => [rule, count, base[from]?.[rule]?.count ?? 0] as const,
                  )
                  .filter(([, count, before]) => count > before)
                  .map(([rule, count, before]) => `${rule} ${before} → ${count}`);
                return over.length > 0 ? over.join(", ") : null;
              },
            );
      if (moved !== null && "from" in moved) {
        notes.push(`${file}: baseline entry moved from ${moved.from} (${RENAMED}): ${held}`);
        continue;
      }
      added.push({ file, detail: `${file} (${held})${moved === null ? "" : `: ${moved.reason}`}` });
    }
    if (added.length > 0 && !rejected) {
      const message =
        "New files do not get a baseline; it only freezes debt that existed when a rule was adopted.";
      const fix = `restore the entries from ${ref}, fix the violations oxlint reports in these files, then run \`oxlint --prune-suppressions\`. A moved or renamed file keeps its debt (\`od-harness baseline move <old path> <new path>\`) only when its old path is gone, its entry does not grow, and ${seesRename(ref)}.`;
      errors.push(
        `${suppressionsPath}: suppresses violations in ${added.length === 1 ? "a file" : `${added.length} files`} that ${at} does not have: ${added
          .slice(0, 10)
          .map(({ detail }) => detail)
          .join("; ")}${added.length > 10 ? "; …" : ""}. ${message} Fix: ${fix}`,
      );
      for (const { file, detail } of added) {
        addDiagnostic({
          file: suppressionsPath,
          line: line(file),
          kind: "new-file-suppressions",
          message: `suppresses violations in ${detail}, which ${at} does not have. ${message}`,
          fix,
        });
      }
    }
    if (base !== null) {
      const baseTotals = totals(base);
      const headTotals = totals(head);
      for (const [rule, headTotal] of [...headTotals].toSorted(([a], [b]) => a.localeCompare(b))) {
        const baseTotal = baseTotals.get(rule) ?? 0;
        if (headTotal <= baseTotal) {
          if (headTotal < baseTotal) notes.push(`${rule}: ${baseTotal} → ${headTotal}`);
          continue;
        }
        if (baseTotal > 0 && upgrade !== null) {
          notes.push(
            `${rule}: ${baseTotal} → ${headTotal} (allowed: ${upgrade} in this change, which the owner reviews).`,
          );
          continue;
        }
        const admitted = baseTotal === 0 ? admits(rule) : null;
        if (admitted?.ok) {
          notes.push(
            `${rule}: enters the baseline with ${headTotal} (allowed: ${admitted.why}, which the owner reviews).`,
          );
          continue;
        }
        const grown = Object.entries(head)
          .map(
            ([file, rules]) =>
              [file, (rules[rule]?.count ?? 0) - (base[file]?.[rule]?.count ?? 0)] as const,
          )
          .filter(([, delta]) => delta > 0);
        const where =
          grown.length > 0
            ? ` (${grown
                .slice(0, 10)
                .map(([file, delta]) => `${file} +${delta}`)
                .join(", ")}${grown.length > 10 ? ", …" : ""})`
            : "";
        const newRule =
          admitted === null
            ? ""
            : ` A new rule ID enters the baseline only in the change that turns the rule on or upgrades ${HARNESS_PACKAGE}; ${admitted.why}.`;
        fail({
          file: suppressionsPath,
          line: grown[0] ? line(grown[0][0], rule, "count") : 1,
          kind: "suppression-growth",
          rule,
          message: `${rule} grew from ${baseTotal} to ${headTotal}${where}. The baseline only freezes debt that existed when the rule was adopted; new violations must be fixed, not suppressed.${newRule}`,
          fix: `restore ${suppressionsPath} from ${ref}, fix the violations oxlint reports, then run \`oxlint --prune-suppressions\` (it can only shrink the file). Never run \`oxlint --suppress-all\` to get a change through.`,
        });
      }
    }
  }

  // 2. .harness/size-baseline.json
  const headSize = readWorking(cwd, SIZE_BASELINE);
  const baseSize = showFile(cwd, commit, SIZE_BASELINE);
  if (headSize === null) {
    notes.push(`${SIZE_BASELINE}: not present; nothing to compare.`);
  } else {
    const head = readSizeBaseline(headSize, SIZE_BASELINE);
    const line = baselineLines(headSize);
    for (const file of Object.keys(head.files)) {
      if (!existsSync(path.join(cwd, file))) {
        fail({
          file: SIZE_BASELINE,
          line: line("files", file),
          kind: "stale-size-baseline",
          message: `still lists ${file}, which no longer exists.`,
          fix: "run `od-harness size --update` and commit the result. If the file was moved or renamed, run `od-harness baseline move <old path> <new path>` instead.",
        });
      }
    }
    if (baseSize === null) {
      const accepted = newBaseline(
        SIZE_BASELINE,
        `delete ${SIZE_BASELINE} and split every file \`od-harness size\` reports.`,
        "od-harness size --init",
      );
      for (const [file, lines] of Object.entries(head.files)) {
        if (accepted && !baseFiles.has(file) && existsSync(path.join(cwd, file))) {
          fail({
            file: SIZE_BASELINE,
            line: line("files", file),
            kind: "new-size-entry",
            message: `freezes ${file} (${lines} lines), which ${at} does not have. Only files that were over budget before adoption are frozen; a new file must be split instead.`,
            fix: "remove the entry and split the file.",
          });
        }
      }
    } else {
      const base = readSizeBaseline(baseSize, `${SIZE_BASELINE}@${ref}`);
      const claimed = new Set<string>();
      for (const [file, lines] of Object.entries(head.files)) {
        const before = Object.hasOwn(base.files, file) ? base.files[file] : undefined;
        if (before === undefined) {
          const moved = movedFrom(
            file,
            (from) => Object.hasOwn(base.files, from),
            claimed,
            (from) => {
              const frozen = base.files[from] ?? 0;
              return lines > frozen ? `${frozen} → ${lines} lines` : null;
            },
          );
          if (moved !== null && "from" in moved) {
            notes.push(
              `${file}: frozen size moved from ${moved.from} (${RENAMED}): ${lines} lines`,
            );
            continue;
          }
          fail({
            file: SIZE_BASELINE,
            line: line("files", file),
            kind: "new-size-entry",
            message: `adds ${file} (${lines} lines)${moved === null ? "" : `, ${moved.reason}`}. Only files that were over budget at adoption are frozen; a new or newly oversized file must be split instead.`,
            fix: `remove the entry and split the file. A moved file keeps its frozen size (\`od-harness baseline move\`) only when its old path is gone, the size does not grow, and ${seesRename(ref)}.`,
          });
        } else if (lines > before) {
          fail({
            file: SIZE_BASELINE,
            line: line("files", file),
            kind: "size-baseline-growth",
            message: `raises ${file} from ${before} to ${lines} lines. Frozen files may only shrink.`,
            fix: `restore the entry to ${before} and move code out of the file.`,
          });
        } else if (lines < before) {
          notes.push(`${file}: size baseline ${before} → ${lines}`);
        }
      }
    }
  }

  if (errors.length > 0) errors.push(`See ${RATCHET_DOCS}`);
  return { ok: errors.length === 0, errors, diagnostics, notes };
}
