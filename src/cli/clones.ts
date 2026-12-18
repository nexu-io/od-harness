// od-harness clones --base <ref>: duplicated code (jscpd). Clones that exist at the base are
// tolerated; a clone this change adds fails. jscpd builds the comparison itself
// (`--baseline-from-ref`: it scans the base commit with the same settings and identifies a clone by
// the text of its two fragments, so a renamed file keeps its clones), so there is no baseline file.
// A change also fails when it hides code from jscpd without review: jscpd:ignore markers anywhere
// in the text of the lines it adds or edits, or files it adds or edits that ignore rules exclude.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { HARNESS_CONFIG, readHarnessConfig } from "./config.ts";
import type { Diagnostic, GateOutcome } from "./diagnostic.ts";
import { loadJscpd } from "./gate-tools.ts";
import {
  EnvironmentError,
  UsageError,
  changedFiles,
  changedLines,
  directGateBase,
  ignoredTrackedFiles,
} from "./git.ts";
import {
  JSCPD_EXTENSIONS,
  addedLinesMatching,
  changedIgnoredFiles,
  nodeShebangFiles,
  scriptPathspecs,
} from "./hiding.ts";

const CLONES_DOCS = "https://github.com/nexu-io/od-harness/blob/main/docs/clones.md";
// The markers jscpd honours, built from parts: the gate reads the raw text of every line this
// change adds, so a literal marker here would fail it like any other.
const START_MARKER = ["jscpd", "ignore-start"].join(":");
const END_MARKER = ["jscpd", "ignore-end"].join(":");

/**
 * jscpd settings: formats and thresholds of the maintainability report openmotion and opengame ran
 * before. od-harness ignores no path or file name of its own: every glob jscpd leaves out comes
 * from `clones.ignore` in .harness/config.json, which the owner reviews (docs/adopting.md has the
 * recommended list). jscpd itself skips what .gitignore and .ignore files exclude.
 */
export const JSCPD_SETTINGS: {
  format: string[];
  mode: string;
  minLines: number;
  minTokens: number;
} = {
  format: ["javascript", "typescript", "jsx", "tsx"],
  mode: "weak",
  minLines: 12,
  minTokens: 80,
};

export interface ClonesOptions {
  cwd: string;
  base: string;
}

export interface ClonesResult extends GateOutcome {
  summary: string;
}

interface Fragment {
  name: string;
  start: number;
  end: number;
}

interface Clone {
  format: string;
  lines: number;
  isNew: boolean;
  firstFile: Fragment;
  secondFile: Fragment;
}

interface Report {
  duplicates: Clone[];
  statistics: { total: { clones: number; newClones: number; sources: number } };
}

function where(fragment: Fragment): string {
  return `${fragment.name}:${fragment.start}-${fragment.end}`;
}

function readReport(file: string, failure: string): Report {
  if (!existsSync(file)) throw new EnvironmentError(`jscpd wrote no report. ${failure}`);
  try {
    const report = JSON.parse(readFileSync(file, "utf8")) as Report;
    if (!Array.isArray(report.duplicates) || typeof report.statistics?.total !== "object") {
      throw new TypeError("unexpected shape");
    }
    return report;
  } catch (error) {
    throw new EnvironmentError(`jscpd wrote an unreadable report (${String(error)}). ${failure}`);
  }
}

/**
 * A line that holds either marker. jscpd finds them in the raw text of a file, in a comment, a
 * string, a template literal, a regular expression, JSX text or code alike, so every place counts.
 */
const MARKER = new RegExp(`${START_MARKER}|${END_MARKER}`);

export function runClones(options: ClonesOptions): ClonesResult {
  const { cwd } = options;
  if (!options.base) throw new UsageError("missing --base <ref>");
  const commit = directGateBase(cwd, options.base);
  const at = `${options.base} (${commit.slice(0, 10)})`;
  const ignore = readHarnessConfig(cwd).clonesIgnore;
  const { runJscpd } = loadJscpd();
  const temp = mkdtempSync(path.join(tmpdir(), "od-harness-clones-"));
  let report: Report;
  try {
    const config = path.join(temp, "jscpd.json");
    writeFileSync(config, JSON.stringify({ ...JSCPD_SETTINGS, ignore }));
    const output = path.join(temp, "report");
    const result = runJscpd(
      [
        "--config",
        config,
        "--baseline-from-ref",
        commit,
        "--fail-on-new-clones",
        "0",
        "--reporters",
        "json,silent",
        "--output",
        output,
        "--no-colors",
        ".",
      ],
      { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
    );
    if (result.error) throw result.error;
    const failure = `jscpd exited with ${result.status ?? result.signal}: ${`${result.stderr}${result.stdout}`.trim().slice(-2000)}`;
    report = readReport(path.join(output, "jscpd-report.json"), failure);
    // Exit 1 with no new clone in the report means jscpd failed (bad config, git error).
    if (result.status !== 0 && !report.duplicates.some((clone) => clone.isNew)) {
      throw new EnvironmentError(failure);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }

  const { total } = report.statistics;
  if (total.sources === 0) {
    throw new EnvironmentError(
      `jscpd scanned no file in ${cwd}: the globs in clones.ignore of ${HARNESS_CONFIG} (od-harness has no ignore list of its own) leave nothing, or no JavaScript or TypeScript file is large enough. Fix the globs, or turn the clones gate off for a repository without such code.`,
    );
  }
  // jscpd pairs the copies of a fragment in scan order, so moving a file with three or more copies
  // can pair them differently and make jscpd call an old clone new. A clone this change adds
  // touches lines it adds or edits; one that only re-pairs untouched code is not new.
  const reported = report.duplicates.filter((clone) => clone.isNew);
  // jscpd also reads files without an extension in JSCPD_EXTENSIONS as JavaScript when their first
  // line is a shebang that contains `node`. Check changed paths and ignored tracked files so marker
  // checks, ignored file checks and changedLines cover them too (also when an ignore rule newly
  // hides one).
  const shebang = nodeShebangFiles(cwd, [
    ...changedFiles(cwd, commit),
    ...ignoredTrackedFiles(cwd, []),
    ...ignoredTrackedFiles(cwd, [], ".ignore"),
  ]);
  const extra = new Set([
    ...shebang,
    ...reported.flatMap((clone) => [clone.firstFile.name, clone.secondFile.name]),
  ]);
  const changed = changedLines(cwd, commit, scriptPathspecs(JSCPD_EXTENSIONS, [], [...extra]));
  const touchedLine = (fragment: Fragment): number | undefined => {
    const range = changed
      .get(fragment.name)
      ?.find(([start, end]) => start <= fragment.end && end >= fragment.start);
    return range && Math.max(range[0], fragment.start);
  };
  const added = reported.flatMap((clone) => {
    const { firstFile, secondFile } = clone;
    const firstLine = touchedLine(firstFile);
    if (firstLine !== undefined) return [{ clone, file: firstFile.name, line: firstLine }];
    const secondLine = touchedLine(secondFile);
    return secondLine === undefined ? [] : [{ clone, file: secondFile.name, line: secondLine }];
  });
  const repaired = reported.length - added.length;
  const summary = `${total.sources} files, ${total.clones} clones, ${added.length} new against ${at}${repaired > 0 ? `; ${repaired} re-paired in unchanged code, not counted` : ""}`;
  const errors: string[] = [];
  const diagnostics: Diagnostic[] = [];
  if (added.length > 0) {
    const message = "This change copies code instead of reusing it.";
    const fix = `extract the shared code into one function or module and call it from both places (look for an existing implementation first), then run \`od-harness clones --base ${options.base}\` again. Editing code that was already duplicated also makes its clone new, because jscpd identifies a clone by its text: deduplicate it in this change.`;
    const exemption = `code the gate does not check (tests, fixtures, generated or vendored code) is listed in "clones": {"ignore": [...]} in ${HARNESS_CONFIG}, which the owner reviews; od-harness ignores nothing else. Never use jscpd:ignore markers.`;
    const describe = (clone: Clone): string =>
      `${where(clone.firstFile)} duplicates ${where(clone.secondFile)} (${clone.lines} lines)`;
    errors.push(
      `${added.length === 1 ? "A new duplicated fragment" : `${added.length} new duplicated fragments`} (at least ${JSCPD_SETTINGS.minLines} lines and ${JSCPD_SETTINGS.minTokens} tokens; the ${total.clones - added.length} clones ${at} already has are tolerated):`,
      ...added.slice(0, 50).map(({ clone }) => `  ${describe(clone)}`),
      ...(added.length > 50 ? [`  … and ${added.length - 50} more`] : []),
      `${message} Fix: ${fix} Exemption: ${exemption}`,
    );
    for (const { clone, file, line } of added) {
      diagnostics.push({
        file,
        line,
        kind: "duplicate-fragment",
        message: `${message} ${describe(clone)}.`,
        fix,
        exemption,
        docs: CLONES_DOCS,
      });
    }
  }
  // Markers on the lines this change adds or edits (also markers moved from elsewhere), in the
  // files jscpd scans: every extension it reads as one of the four formats (`.es` and `.es6` too)
  // and files without such an extension whose first line is a shebang that contains `node`.
  const scanned = scriptPathspecs(JSCPD_EXTENSIONS, ignore, shebang);
  const markers = addedLinesMatching(cwd, changed, MARKER, scanned);
  if (markers.length > 0) {
    const message =
      "jscpd honours the marker text anywhere in a file, in a comment, a string or code, so it hides duplicated code from the gate without review.";
    const fix = "remove the marker text and deduplicate the code.";
    const exemption = `exclude generated or vendored files through "clones": {"ignore": [...]} in ${HARNESS_CONFIG} (owner review).`;
    const examples = markers.slice(0, 10).map(({ file, lines }) => `${file} (${lines.length})`);
    errors.push(
      `This change adds jscpd:ignore markers (${START_MARKER} or ${END_MARKER}): ${examples.join(", ")}. ${message} Fix: ${fix} Exemption: ${exemption}`,
    );
    for (const { file, lines } of markers) {
      for (const line of lines) {
        diagnostics.push({
          file,
          line,
          kind: "ignore-marker",
          message: `This change adds a jscpd:ignore marker. ${message}`,
          fix,
          exemption,
          docs: CLONES_DOCS,
        });
      }
    }
  }
  // jscpd skips files that .gitignore or an .ignore file excludes, also tracked ones.
  const hidden = changedIgnoredFiles(cwd, commit, changed, scanned, [".gitignore", ".ignore"]);
  if (hidden.length > 0) {
    const message = "The gate cannot see their clones.";
    const fix =
      "change the rule so it no longer matches them, or add a `!path` exception after it, so jscpd scans them; a rule that excludes a parent directory (`dir/`) cannot be undone with `!path`, because git does not look inside an excluded directory: exclude its contents instead (`dir/*`), then add `!dir/file`.";
    const exemption = `code the gate does not check (generated or vendored code) is listed in "clones": {"ignore": [...]} in ${HARNESS_CONFIG}, which the owner reviews; a file listed there is not reported.`;
    errors.push(
      `jscpd does not scan these tracked files, because .gitignore or an .ignore file excludes them, and this change adds or edits them or the ignore rules: ${hidden.slice(0, 10).join(", ")}${hidden.length > 10 ? ", …" : ""}. ${message} Fix: ${fix} Exemption: ${exemption}`,
    );
    for (const file of hidden) {
      diagnostics.push({
        file,
        kind: "ignored-tracked-file",
        message:
          "jscpd cannot scan this tracked file because .gitignore or an .ignore file excludes it.",
        fix,
        exemption,
        docs: CLONES_DOCS,
      });
    }
  }
  if (errors.length > 0) errors.push(`See ${CLONES_DOCS}`);
  return { ok: errors.length === 0, errors, diagnostics, notes: [], summary };
}
