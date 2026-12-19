// Structured git command policy evaluator (Plan 2.1.2 rows 1, 2, 3, 4-9, 15, 16).
import { isCaseInsensitivePlatform, joinPaths, resolveRepoRelative } from "../paths.ts";
import { parseGitArgv } from "../shell/git-argv.ts";
import { isLongOption, resolveLongOption } from "../shell/options.ts";
import type { AnalyzedCommand, ResolvedArg } from "../shell/types.ts";
import type { HookEvalContext, RuleVerdict } from "../types.ts";
import {
  GIT_C_ALLOWLIST,
  isGitCKeyAllowed,
  isGitConfigWriteKeyAllowed,
  mayBeReleaseTag,
} from "./data.ts";
import { evaluateGitCheckout, evaluateGitRestore, evaluateGitRmMv } from "./git-paths.ts";
import { evaluateGitPush } from "./git-push.ts";
import { checkMessage } from "./attribution.ts";
import { evaluateOpaqueKeywordFallback } from "./opaque.ts";
import { makeVerdict } from "./verdict.ts";

interface ParsedGitCommand {
  readonly subcommand: string | null;
  readonly subArgs: readonly ResolvedArg[];
  readonly effectiveCwd: string;
  readonly cwdUnknown: boolean;
  readonly opaque: boolean;
  readonly unquoted: ResolvedArg | null;
  readonly configPairs: readonly { readonly key: string; readonly raw: string }[];
  readonly configEnvs: readonly { readonly key: string; readonly raw: string }[];
  readonly redirects: readonly string[];
}

const COMMIT_VALUE_FLAGS = new Set([
  "-m",
  "--message",
  "-F",
  "--file",
  "-C",
  "--reuse-message",
  "-c",
  "--reedit-message",
  "--fixup",
  "--squash",
  "-t",
  "--template",
  "--author",
  "--date",
  "--cleanup",
  "--trailer",
  "--pathspec-from-file",
]);

const AM_VALUE_FLAGS = new Set([
  "--directory",
  "--exclude",
  "--include",
  "--whitespace",
  "-C",
  "-p",
  "--quoted-cr",
]);

const TAG_LONG_OPTIONS = [
  "--force",
  "--delete",
  "--trailer",
  "--message",
  "--file",
  "--local-user",
  "--cleanup",
  "--format",
  "--sort",
  "--points-at",
  "--contains",
  "--no-contains",
  "--merged",
  "--no-merged",
];

// Parse modes and operands together so an option value cannot become a flag or tag name.
function tagWriteTargets(args: readonly ResolvedArg[]): ResolvedArg[] {
  const names: ResolvedArg[] = [];
  let force = false;
  let remove = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg) continue;
    if (arg.value === "--") {
      names.push(...args.slice(i + 1));
      break;
    }
    const prefix = arg.value ?? arg.segments?.[0] ?? "";
    if (prefix.startsWith("--")) {
      const option = resolveLongOption(prefix, TAG_LONG_OPTIONS);
      if (option === "--force") force = true;
      else if (option === "--delete") remove = true;
      else if (option && arg.value !== null && !prefix.includes("=")) i++;
    } else if (prefix.startsWith("-")) {
      for (let k = 1; k < prefix.length; k++) {
        const flag = prefix[k];
        if (flag === "f") force = true;
        if (flag === "d") remove = true;
        if (flag === "m" || flag === "F" || flag === "u") {
          // Only a complete -am consumes the next word. In -am"$MSG" the value is attached.
          if (arg.value !== null && k === prefix.length - 1) i++;
          break;
        }
      }
    } else names.push(arg);
  }
  // With --force the optional second operand is the target object.
  return remove ? names : force ? names.slice(0, 1) : [];
}

const CONFIG_VALUE_FLAGS = new Set([
  "-f",
  "--file",
  "--blob",
  "--type",
  "--default",
  "--value",
  "--fixed-value",
]);

/**
 * True when `flagChar` is set in a short-option cluster. A value-taking letter (`-m` in
 * `valueFlags`) ends its cluster, as in git's parse-options: the rest of the word is the value
 * (`-m"fix: ..."`, `-Fnotes.txt`), or the next word is when the letter comes last (`-nm wip`).
 */
function hasShortFlag(
  args: readonly ResolvedArg[],
  flagChar: string,
  valueFlags?: ReadonlySet<string>,
): boolean {
  for (let i = 0; i < args.length; i++) {
    const v = args[i]?.value;
    if (v === "--") break;
    if (!v) continue;
    if (valueFlags?.has(v)) {
      i++;
      continue;
    }
    if (!v.startsWith("-") || v.startsWith("--") || v.length < 2) continue;
    for (let k = 1; k < v.length; k++) {
      const letter = v[k] ?? "";
      if (letter === flagChar) return true;
      if (valueFlags?.has(`-${letter}`) === true) {
        if (k === v.length - 1) i++;
        break;
      }
    }
  }
  return false;
}

function hasLongFlag(
  args: readonly ResolvedArg[],
  flagName: string,
  valueFlags?: ReadonlySet<string>,
): boolean {
  for (let i = 0; i < args.length; i++) {
    const v = args[i]?.value;
    if (v === "--") break;
    if (!v) continue;
    if (isLongOption(v, flagName)) return true;
    if (valueFlags?.has(v)) {
      i++;
      continue;
    }
  }
  return false;
}

function collectPositionals(
  args: readonly ResolvedArg[],
  valueFlags: ReadonlySet<string>,
): ResolvedArg[] {
  const out: ResolvedArg[] = [];
  let afterDashDash = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const v = a?.value;
    if (!a) continue;
    if (!afterDashDash && v === "--") {
      afterDashDash = true;
      continue;
    }
    if (!afterDashDash && v) {
      if (valueFlags.has(v)) {
        i++;
        continue;
      }
      if (v.startsWith("-")) continue;
    }
    out.push(a);
  }
  return out;
}

function parseGitGlobalOptions(cmd: AnalyzedCommand): ParsedGitCommand {
  const argv = parseGitArgv(cmd.args);
  let effectiveCwd = cmd.cwd;
  let cwdUnknown = cmd.cwdUnknown;
  for (const dir of argv.chdirs) {
    if (dir.isStatic && dir.value !== null) {
      effectiveCwd = joinPaths(effectiveCwd, dir.value);
    } else {
      cwdUnknown = true;
    }
  }
  const sub = argv.subIndex === -1 ? undefined : cmd.args[argv.subIndex];
  return {
    subcommand: sub?.isStatic ? sub.value : null,
    subArgs: sub ? cmd.args.slice(argv.subIndex + 1) : [],
    effectiveCwd,
    cwdUnknown,
    opaque: argv.opaque || (sub !== undefined && !sub.isStatic),
    unquoted: argv.unquoted,
    configPairs: argv.configPairs,
    configEnvs: argv.configEnvs,
    redirects: argv.redirects,
  };
}

const CONFIG_READ_SUBCOMMANDS = new Set(["get", "list", "get-all", "get-regexp", "get-urlmatch"]);
const CONFIG_READ_FLAGS = new Set([
  "--get",
  "--get-all",
  "--get-regexp",
  "--get-urlmatch",
  "--list",
  "-l",
]);

function evaluateGitConfig(
  subArgs: readonly ResolvedArg[],
  ctx: HookEvalContext,
  verdicts: RuleVerdict[],
): void {
  const positionals = collectPositionals(subArgs, CONFIG_VALUE_FLAGS);
  const firstVal = positionals[0]?.value;
  let hasReadOnlyFlag = false;
  for (let i = 0; i < subArgs.length; i++) {
    const v = subArgs[i]?.value;
    if (v === "--") break;
    if (!v) continue;
    if (CONFIG_VALUE_FLAGS.has(v)) {
      i++;
      continue;
    }
    if (CONFIG_READ_FLAGS.has(v)) {
      hasReadOnlyFlag = true;
      break;
    }
  }
  if (
    hasReadOnlyFlag ||
    (firstVal !== undefined && firstVal !== null && CONFIG_READ_SUBCOMMANDS.has(firstVal))
  ) {
    return;
  }

  // Skip git 2.46+ write subcommands (`git config set <key> <val>`, `unset <key>`, etc.)
  const writeSubcommands = new Set(["set", "unset", "unset-all", "add", "replace-all"]);
  const hasExplicitWriteFlag = subArgs.some(
    (a) =>
      a.value === "--unset" ||
      a.value === "--unset-all" ||
      a.value === "--add" ||
      a.value === "--replace-all" ||
      a.value === "--remove-section" ||
      a.value === "--rename-section",
  );
  const keyArg = firstVal && writeSubcommands.has(firstVal) ? positionals[1] : positionals[0];
  const valueArg = firstVal && writeSubcommands.has(firstVal) ? positionals[2] : positionals[1];

  // Single positional without explicit write/unset flag (e.g. `git config user.name`) is a read!
  if (!hasExplicitWriteFlag && !valueArg && !(firstVal && writeSubcommands.has(firstVal))) {
    return;
  }

  const key = keyArg?.value;
  if (!key) return;

  if (key.toLowerCase() === "core.hookspath") {
    verdicts.push(
      makeVerdict(
        "git-bypass-hooks",
        ctx,
        "Modifying 'core.hooksPath' via 'git config' is denied.",
      ),
    );
    return;
  }

  if (!isGitConfigWriteKeyAllowed(key)) {
    verdicts.push(
      makeVerdict(
        "git-c-disallowed",
        ctx,
        `Modifying non-allowlisted git config key '${key}' via 'git config' is denied.`,
      ),
    );
  }
}

function cleanupOptions(command: "clean" | "prune", args: readonly ResolvedArg[]) {
  let force = false;
  let dryRun = false;
  let expiry: string | null = null;
  const valueFlag = command === "clean" ? "--exclude" : "--expire";
  for (let i = 0; i < args.length; i++) {
    const value = args[i]?.value;
    if (value === "--") break;
    if (!value?.startsWith("-")) continue;
    if (isLongOption(value, valueFlag)) {
      const eq = value.indexOf("=");
      const operand = eq < 0 ? args[++i]?.value : value.slice(eq + 1);
      if (command === "prune") expiry = operand ?? null;
    } else if (value.startsWith("--")) {
      if (isLongOption(value, "--force")) force = true;
      if (isLongOption(value, "--dry-run")) dryRun = true;
      if (isLongOption(value, "--no-dry-run")) dryRun = false;
      if (isLongOption(value, "--no-force")) force = false;
    } else {
      for (let k = 1; k < value.length; k++) {
        if (command === "clean" && value[k] === "e") {
          if (k === value.length - 1) i++;
          break;
        }
        if (value[k] === "f") force = true;
        if (value[k] === "n") dryRun = true;
      }
    }
  }
  return { force, dryRun, expiry };
}

/** A git expiry date that covers every unreachable object now: `now`, `all`, or within a day. */
function isImmediateExpiry(date: string): boolean {
  const d = date.trim().toLowerCase();
  return d === "now" || d === "all" || /^\d+[._ ]?(?:seconds?|minutes?|hours?)[._ ]ago$/.test(d);
}

export function evaluateGitCommand(cmd: AnalyzedCommand, ctx: HookEvalContext): RuleVerdict[] {
  const verdicts: RuleVerdict[] = [];
  const parsed = parseGitGlobalOptions(cmd);
  const caseInsensitive = isCaseInsensitivePlatform(ctx.platform);

  // An unquoted expansion up to the subcommand slot may hold any options (`-c core.hooksPath=...`)
  // or another subcommand, so even a read-only subcommand is not known to be safe (row 22).
  if (parsed.unquoted) {
    verdicts.push(
      makeVerdict(
        "opaque-deny",
        ctx,
        `'${parsed.unquoted.raw}' before or as the git subcommand has an unquoted expansion that the shell may split into other git options or another subcommand. Quote it ("$DIR") or cd into the directory first.`,
      ),
    );
    return verdicts;
  }

  // Check `-c` keys (Row 1 if core.hooksPath, Row 3 if not allowlisted)
  for (const pair of parsed.configPairs) {
    if (pair.key.toLowerCase() === "core.hookspath") {
      verdicts.push(
        makeVerdict(
          "git-bypass-hooks",
          ctx,
          `Overriding 'core.hooksPath' via 'git -c ${pair.raw}' is denied.`,
        ),
      );
    } else if (!isGitCKeyAllowed(pair.key)) {
      verdicts.push(
        makeVerdict(
          "git-c-disallowed",
          ctx,
          `Git config override '-c ${pair.key}' is not in the allowlist (${GIT_C_ALLOWLIST.join(", ")}).`,
        ),
      );
    }
  }

  // Check `--config-env` (Row 1 if core.hooksPath, Row 3 otherwise)
  for (const pair of parsed.configEnvs) {
    if (pair.key.toLowerCase() === "core.hookspath") {
      verdicts.push(
        makeVerdict(
          "git-bypass-hooks",
          ctx,
          `Overriding 'core.hooksPath' via '--config-env=${pair.raw}' is denied.`,
        ),
      );
    } else {
      verdicts.push(
        makeVerdict(
          "git-c-disallowed",
          ctx,
          `Setting git config from environment via '--config-env=${pair.raw}' is denied.`,
        ),
      );
    }
  }

  // `--git-dir`, `--work-tree`, `--exec-path=` are the command-line forms of row 2's redirect variables
  for (const option of parsed.redirects) {
    verdicts.push(
      makeVerdict(
        "git-redirect-option",
        ctx,
        `'git ${option}' points git at another repository, work tree or executable directory.`,
      ),
    );
  }

  // A dynamic word where the subcommand or a global option belongs: keyword fallback (row 22)
  if (parsed.opaque) {
    evaluateOpaqueKeywordFallback(
      cmd.rawCommand,
      "dynamic git subcommand or option",
      ctx,
      verdicts,
    );
    return verdicts;
  }

  const sub = parsed.subcommand;
  const subArgs = parsed.subArgs;
  if (!sub) return verdicts;
  if (sub === "commit" || sub === "notes")
    checkMessage(
      sub,
      subArgs,
      parsed.cwdUnknown ? null : parsed.effectiveCwd,
      cmd.messageInput,
      ctx,
      verdicts,
    );
  const pathCtx = { cwd: parsed.effectiveCwd, cwdUnknown: parsed.cwdUnknown, caseInsensitive };

  switch (sub) {
    case "commit":
    case "am": {
      const valueFlags = sub === "commit" ? COMMIT_VALUE_FLAGS : AM_VALUE_FLAGS;
      const noVerify =
        hasLongFlag(subArgs, "--no-verify", valueFlags) || hasShortFlag(subArgs, "n", valueFlags);
      if (noVerify) {
        verdicts.push(
          makeVerdict(
            "git-bypass-hooks",
            ctx,
            `Bypassing git hooks in 'git ${sub}' with '--no-verify' / '-n' is denied.`,
            { advisory: sub === "commit" },
          ),
        );
      }
      break;
    }

    case "merge":
    case "cherry-pick":
    case "rebase": {
      if (hasLongFlag(subArgs, "--no-verify", COMMIT_VALUE_FLAGS)) {
        verdicts.push(
          makeVerdict(
            "git-bypass-hooks",
            ctx,
            `Bypassing git hooks in 'git ${sub}' with '--no-verify' is denied.`,
          ),
        );
      }
      break;
    }

    case "config":
      evaluateGitConfig(subArgs, ctx, verdicts);
      break;

    case "push":
      evaluateGitPush(subArgs, ctx, verdicts, parsed.cwdUnknown ? null : parsed.effectiveCwd);
      break;

    case "tag": {
      for (const t of tagWriteTargets(subArgs)) {
        if (mayBeReleaseTag(t.value, t.segments?.[0])) {
          verdicts.push(
            makeVerdict(
              "publish-or-tag",
              ctx,
              `Force-moving or deleting release tag '${t.value ?? t.raw}' is denied.`,
            ),
          );
        }
      }
      break;
    }

    case "reset": {
      if (subArgs.some((a) => isLongOption(a.value, "--hard"))) {
        verdicts.push(
          makeVerdict(
            "local-destructive",
            ctx,
            "`git reset --hard` permanently discards uncommitted local changes.",
          ),
        );
      }
      break;
    }

    case "clean": {
      const { force, dryRun } = cleanupOptions("clean", subArgs);
      if (force && !dryRun) {
        verdicts.push(
          makeVerdict(
            "local-destructive",
            ctx,
            "`git clean -f` permanently deletes untracked files.",
          ),
        );
      }
      break;
    }

    case "checkout":
      evaluateGitCheckout(subArgs, pathCtx, ctx, verdicts);
      break;

    case "restore":
      evaluateGitRestore(subArgs, pathCtx, ctx, verdicts);
      break;

    case "rm":
    case "mv":
      evaluateGitRmMv(sub, subArgs, pathCtx, ctx, verdicts);
      break;

    case "stash": {
      const action = subArgs.find((a) => a.value && !a.value.startsWith("-"))?.value;
      if (action === "drop" || action === "clear") {
        verdicts.push(
          makeVerdict(
            "local-destructive",
            ctx,
            `\`git stash ${action}\` permanently destroys stashed work.`,
          ),
        );
      }
      break;
    }

    case "reflog": {
      if (subArgs[0]?.value === "expire") {
        verdicts.push(
          makeVerdict(
            "local-destructive",
            ctx,
            "`git reflog expire` removes reflog recovery entries permanently.",
          ),
        );
      }
      break;
    }

    case "prune": {
      const { dryRun, expiry } = cleanupOptions("prune", subArgs);
      if (!dryRun && (expiry === null || isImmediateExpiry(expiry))) {
        verdicts.push(
          makeVerdict(
            "local-destructive",
            ctx,
            "Git prune permanently removes unreachable objects.",
          ),
        );
      }
      break;
    }

    case "gc": {
      const prunesNow = subArgs.some(
        ({ value }) =>
          value != null &&
          isLongOption(value, "--prune") &&
          value.includes("=") &&
          isImmediateExpiry(value.slice(value.indexOf("=") + 1)),
      );
      if (prunesNow) {
        verdicts.push(
          makeVerdict(
            "local-destructive",
            ctx,
            "`git gc --prune=now` permanently removes unreachable git objects.",
          ),
        );
      }
      break;
    }

    case "apply": {
      const isCheckOnly = subArgs.some(
        (a) => a.value === "--check" || a.value === "--stat" || a.value === "--summary",
      );
      if (!isCheckOnly) {
        const dirArg = subArgs.find((a) => a.value?.startsWith("--directory="));
        const targetDir = dirArg?.value ? dirArg.value.slice("--directory=".length) : ".";
        const resolved = resolveRepoRelative(
          targetDir,
          parsed.effectiveCwd,
          ctx.repoRoot,
          caseInsensitive,
        );
        if (parsed.cwdUnknown || resolved.relPath === "." || resolved.outsideRepo) {
          verdicts.push(
            makeVerdict(
              "shell-opaque-write",
              ctx,
              "`git apply` performs an opaque multi-file write covering the repository root.",
            ),
          );
        }
      }
      break;
    }

    default:
      break;
  }

  return verdicts;
}
