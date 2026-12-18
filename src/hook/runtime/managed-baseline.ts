import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  formatSuppressions,
  parseSuppressions,
  SUPPRESSIONS,
  type Suppressions,
} from "../../cli/suppressions.ts";
import { analyzeShellCommand } from "../shell/expand.ts";
import type { NormalizedHookInput } from "../types.ts";
import { readOptional } from "./io.ts";

/**
 * A standalone suppression baseline command. `root` is the directory whose
 * baseline it rewrites. A `trusted` call (paired by its tool call ID) keeps
 * its exemption without a content check; a verified result also advances
 * earlier guards.
 */
export interface ManagedBaseline {
  kind: "shrink" | "move";
  root: string;
  trusted: boolean;
}

export type RefreshSnapshot = { mode: number; contents: string };

export function managedBaselineCommand(input: NormalizedHookInput): ManagedBaseline | undefined {
  if (!input.command || !/baseline|--prune-suppressions/.test(input.command)) return undefined;
  const analysis = analyzeShellCommand(input.command, input.cwd);
  if (
    analysis.opaqueSegments.length ||
    analysis.writeTargets.length ||
    analysis.pipesToInterpreter.length
  ) {
    return undefined;
  }
  const commands = analysis.commands.filter(
    (command) => command.name !== "npm" && command.name !== "pnpm" && command.name !== "yarn",
  );
  const [command] = commands;
  if (
    commands.length !== 1 ||
    !command ||
    command.rawCommand.trim() !== input.command.trim() ||
    analysis.envAssignments.length > 0 ||
    command.cwdUnknown
  )
    return undefined;
  const args = command.args.map((arg) => arg.value);
  const trusted = !!input.toolUseId;
  if (command.name === "oxlint" && args.includes("--prune-suppressions")) {
    if (args.some((arg) => arg?.startsWith("--suppress"))) return undefined;
    return { kind: "shrink", root: command.cwd, trusted };
  }
  if (command.name === "od-harness" && args[0] === "baseline" && args[1] === "move") {
    return { kind: "move", root: command.cwd, trusted };
  }
  if (
    command.name === "od-harness" &&
    args.length === 2 &&
    args[0] === "baseline" &&
    args[1] === "refresh"
  )
    return { kind: "shrink", root: command.cwd, trusted: false };
  return undefined;
}

// A wrapper's `-C` directory is normalized with forward slashes and a lower
// case drive letter, while repository roots come from realpath.
const windowsRoot = (p: string) =>
  path.win32.resolve(p).replace(/^[a-z]:/, (drive) => drive.toUpperCase());

export function sameRoot(
  a: string,
  b: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== "win32") return path.posix.resolve(a) === path.posix.resolve(b);
  return windowsRoot(a) === windowsRoot(b);
}

// Retain the baseline for a managed command. Bind the comparison to the
// same regular file contents and mode that protectedSnapshot fingerprinted.
export function refreshSnapshot(
  root: string,
  hash: string | undefined,
): RefreshSnapshot | undefined {
  if (!hash) return undefined;
  try {
    const file = path.join(root, SUPPRESSIONS);
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1) return undefined;
    const contents = readOptional(file);
    if (
      contents === undefined ||
      createHash("sha256").update(String(stat.mode)).update("\0").update(contents).digest("hex") !==
        hash
    )
      return undefined;
    return { mode: stat.mode, contents };
  } catch {
    // fail-open: An unreadable baseline keeps its normal protection.
    return undefined;
  }
}

function parsed(
  before: RefreshSnapshot | undefined,
  after: RefreshSnapshot | undefined,
): [Suppressions, Suppressions] | undefined {
  if (!before || !after || before.mode !== after.mode) return undefined;
  const previous = parseSuppressions(before.contents, SUPPRESSIONS);
  const current = parseSuppressions(after.contents, SUPPRESSIONS);
  if (!isDeepStrictEqual(JSON.parse(after.contents), current)) return undefined;
  return [previous, current];
}

// No entry grows or appears. A pure reformat is accepted only as the exact
// file the CLI writes, so it cannot carry anything the parser drops.
function shrank(before?: RefreshSnapshot, after?: RefreshSnapshot): boolean {
  const pair = parsed(before, after);
  if (!pair) return false;
  const [previous, current] = pair;
  let removed = Object.keys(current).length < Object.keys(previous).length;
  for (const [file, rules] of Object.entries(current)) {
    const prior = previous[file];
    if (!prior || !Object.hasOwn(previous, file)) return false;
    removed ||= Object.keys(rules).length < Object.keys(prior).length;
    for (const [rule, { count }] of Object.entries(rules)) {
      const old = prior[rule];
      if (!old || !Object.hasOwn(prior, rule) || count > old.count) return false;
      removed ||= count < old.count;
    }
  }
  return removed || after!.contents === formatSuppressions(current);
}

// Every new key takes the unchanged rules of exactly one removed key, so the
// per-file counts and totals stay the same. Ratchet checks the renames.
function moved(before?: RefreshSnapshot, after?: RefreshSnapshot): boolean {
  const pair = parsed(before, after);
  if (!pair || after!.contents !== formatSuppressions(pair[1])) return false;
  const [previous, current] = pair;
  const gone = Object.keys(previous).filter((file) => !Object.hasOwn(current, file));
  const added = Object.keys(current).filter((file) => !Object.hasOwn(previous, file));
  if (!added.length || gone.length !== added.length) return false;
  const pool = gone.map((file) => previous[file]);
  for (const [file, rules] of Object.entries(current)) {
    if (Object.hasOwn(previous, file)) {
      if (!isDeepStrictEqual(previous[file], rules)) return false;
      continue;
    }
    const match = pool.findIndex((prior) => isDeepStrictEqual(prior, rules));
    if (match < 0) return false;
    pool.splice(match, 1);
  }
  return true;
}

/** "advance" for a verified result, "accept" for a trusted call, otherwise reject. */
export function baselineVerdict(
  command: ManagedBaseline | undefined,
  root: string,
  failed: boolean,
  before: RefreshSnapshot | undefined,
  after: string | undefined,
): "advance" | "accept" | undefined {
  if (!command) return undefined;
  try {
    const check = command.kind === "move" ? moved : shrank;
    if (sameRoot(command.root, root) && !failed && check(before, refreshSnapshot(root, after)))
      return "advance";
  } catch {
    // fail-open: A malformed baseline is never a verified maintenance result.
  }
  return command.trusted ? "accept" : undefined;
}
