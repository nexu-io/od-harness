// Structured git command policy evaluator (Plan 2.1.2 rows 1, 3, 4-9, 15, 16).
import {
  classifyProtectedPath,
  isCaseInsensitivePlatform,
  joinPaths,
  resolveRepoRelative,
} from "../paths.ts";
import type { AnalyzedCommand, ResolvedArg } from "../shell/types.ts";
import type { HookEvalContext, RuleVerdict } from "../types.ts";
import { RULE_TABLE, getRuleDecision, isGitCKeyAllowed, isProtectedTag } from "./data.ts";
import { evaluateGitPush } from "./git-push.ts";

interface ParsedGitCommand {
  readonly subcommand: string | null;
  readonly subArgs: readonly ResolvedArg[];
  readonly effectiveCwd: string;
  readonly cwdUnknown: boolean;
  readonly configPairs: readonly { readonly key: string; readonly raw: string }[];
  readonly configEnvs: readonly { readonly key: string; readonly raw: string }[];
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

const TAG_VALUE_FLAGS = new Set([
  "-m",
  "--message",
  "-F",
  "--file",
  "-u",
  "--local-user",
  "--cleanup",
  "--format",
  "--sort",
  "--points-at",
  "--contains",
  "--no-contains",
  "--merged",
  "--no-merged",
  "--color",
]);

const CONFIG_VALUE_FLAGS = new Set([
  "-f",
  "--file",
  "--blob",
  "--type",
  "--default",
  "--value",
  "--fixed-value",
]);

const CHECKOUT_VALUE_FLAGS = new Set([
  "-b",
  "-B",
  "--orphan",
  "--conflict",
  "--pathspec-from-file",
  "-U",
  "--unified",
]);

function makeVerdict(ruleId: string, ctx: HookEvalContext, reason: string): RuleVerdict {
  const def = RULE_TABLE[ruleId];
  return {
    ruleId,
    row: def?.row ?? "?",
    decision: getRuleDecision(ruleId, ctx.agent),
    reason,
  };
}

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
    if (v.startsWith("-") && !v.startsWith("--") && v.length > 1) {
      if (v.slice(1).includes(flagChar)) return true;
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
    if (v === flagName) return true;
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
  let effectiveCwd = cmd.cwd;
  let cwdUnknown = cmd.cwdUnknown;
  const configPairs: { key: string; raw: string }[] = [];
  const configEnvs: { key: string; raw: string }[] = [];
  let i = 0;
  const args = cmd.args;

  const valueGlobals = new Set([
    "-C",
    "-c",
    "--git-dir",
    "--work-tree",
    "--namespace",
    "--super-prefix",
    "--config-env",
    "--exec-path",
  ]);

  while (i < args.length) {
    const a = args[i];
    const v = a?.value;
    if (!a || v === null || v === undefined) {
      i++;
      continue;
    }
    if (!v.startsWith("-")) break;

    if (v === "-C") {
      const dir = args[i + 1];
      if (dir?.isStatic && dir.value !== null) {
        effectiveCwd = joinPaths(effectiveCwd, dir.value);
      } else {
        cwdUnknown = true;
      }
      i += 2;
      continue;
    }
    if (v.startsWith("-C") && v.length > 2) {
      effectiveCwd = joinPaths(effectiveCwd, v.slice(2));
      i++;
      continue;
    }
    if (v === "-c") {
      const pair = args[i + 1];
      if (pair) {
        const text = pair.value ?? pair.raw;
        const eq = text.indexOf("=");
        const key = eq === -1 ? text : text.slice(0, eq);
        configPairs.push({ key, raw: pair.raw });
      }
      i += 2;
      continue;
    }
    if (v.startsWith("-c") && v.length > 2) {
      const text = v.slice(2);
      const eq = text.indexOf("=");
      configPairs.push({ key: eq === -1 ? text : text.slice(0, eq), raw: a.raw });
      i++;
      continue;
    }
    if (v === "--config-env") {
      const pair = args[i + 1];
      if (pair) {
        const text = pair.value ?? pair.raw;
        const eq = text.indexOf("=");
        configEnvs.push({ key: eq === -1 ? text : text.slice(0, eq), raw: pair.raw });
      }
      i += 2;
      continue;
    }
    if (v.startsWith("--config-env=")) {
      const text = v.slice("--config-env=".length);
      const eq = text.indexOf("=");
      configEnvs.push({ key: eq === -1 ? text : text.slice(0, eq), raw: a.raw });
      i++;
      continue;
    }
    if (valueGlobals.has(v)) {
      i += 2;
      continue;
    }
    i++;
  }

  const sub = args[i];
  return {
    subcommand: sub?.isStatic ? sub.value : null,
    subArgs: sub ? args.slice(i + 1) : [],
    effectiveCwd,
    cwdUnknown,
    configPairs,
    configEnvs,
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

  if (!isGitCKeyAllowed(key)) {
    verdicts.push(
      makeVerdict(
        "git-c-disallowed",
        ctx,
        `Modifying non-allowlisted git config key '${key}' via 'git config' is denied.`,
      ),
    );
  }
}

export function evaluateGitCommand(cmd: AnalyzedCommand, ctx: HookEvalContext): RuleVerdict[] {
  const verdicts: RuleVerdict[] = [];
  const parsed = parseGitGlobalOptions(cmd);
  const caseInsensitive = isCaseInsensitivePlatform(ctx.platform);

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
          `Git config override '-c ${pair.key}' is not in the allowlist (color.*, core.pager, advice.*, user.name, user.email).`,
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

  const sub = parsed.subcommand;
  const subArgs = parsed.subArgs;
  if (!sub) return verdicts;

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
      evaluateGitPush(subArgs, ctx, verdicts);
      break;

    case "tag": {
      const isForce =
        hasLongFlag(subArgs, "--force", TAG_VALUE_FLAGS) ||
        hasShortFlag(subArgs, "f", TAG_VALUE_FLAGS);
      const isDelete =
        hasLongFlag(subArgs, "--delete", TAG_VALUE_FLAGS) ||
        hasShortFlag(subArgs, "d", TAG_VALUE_FLAGS);
      if (isForce || isDelete) {
        const tagNames = collectPositionals(subArgs, TAG_VALUE_FLAGS);
        for (const t of tagNames) {
          if (t.value && isProtectedTag(t.value, true)) {
            verdicts.push(
              makeVerdict(
                "publish-or-tag",
                ctx,
                `Force-moving or deleting release tag '${t.value}' is denied.`,
              ),
            );
          }
        }
      }
      break;
    }

    case "reset": {
      if (subArgs.some((a) => a.value === "--hard")) {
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
      const hasForce = subArgs.some((a) => a.value === "--force") || hasShortFlag(subArgs, "f");
      const isDryRun = subArgs.some((a) => a.value === "--dry-run") || hasShortFlag(subArgs, "n");
      if (hasForce && !isDryRun) {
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

    case "checkout": {
      const dashDashIdx = subArgs.findIndex((a) => a.value === "--");
      const createsBranch = subArgs.some(
        (a) => a.value === "-b" || a.value === "-B" || a.value === "--orphan",
      );
      let checks: ResolvedArg[];
      if (dashDashIdx !== -1) {
        checks = subArgs.slice(dashDashIdx + 1);
      } else if (createsBranch) {
        checks = [];
      } else {
        const pos = collectPositionals(subArgs, CHECKOUT_VALUE_FLAGS);
        // `git checkout .` or `git checkout <rev> <file...>`
        if (pos.length === 1 && (pos[0]?.value === "." || pos[0]?.value === "./")) {
          checks = pos;
        } else if (pos.length >= 2) {
          checks = pos.slice(1);
        } else {
          checks = [];
        }
      }

      for (const p of checks) {
        if (!p.value) continue;
        if (p.value === "." || p.value === "./" || p.value === ":/") {
          verdicts.push(
            makeVerdict(
              "local-destructive",
              ctx,
              "`git checkout -- .` discards all uncommitted working tree changes.",
            ),
          );
          continue;
        }
        const resolved = resolveRepoRelative(
          p.value,
          parsed.effectiveCwd,
          ctx.repoRoot,
          caseInsensitive,
        );
        if (resolved.relPath === ".") {
          verdicts.push(
            makeVerdict(
              "local-destructive",
              ctx,
              "`git checkout` targeting the repository root discards all uncommitted changes.",
            ),
          );
          continue;
        }
        if (resolved.relPath !== null) {
          const cls = classifyProtectedPath(resolved.relPath, ctx.config, { caseInsensitive });
          if (cls.kind === "D" || cls.kind === "G") {
            verdicts.push(
              makeVerdict(
                "shell-write-protected",
                ctx,
                `Overwriting protected file '${resolved.relPath}' via 'git checkout' is denied. ${cls.reason ?? ""}`,
              ),
            );
          }
        }
      }
      break;
    }

    case "restore": {
      let hasSource = false;
      const positionals: ResolvedArg[] = [];
      let afterDashDash = false;
      for (let i = 0; i < subArgs.length; i++) {
        const a = subArgs[i];
        const v = a?.value;
        if (!a) continue;
        if (!afterDashDash && v === "--") {
          afterDashDash = true;
          continue;
        }
        if (!afterDashDash && (v === "--source" || v === "-s")) {
          hasSource = true;
          i++;
          continue;
        }
        if (
          !afterDashDash &&
          v &&
          (v.startsWith("--source=") || (v.startsWith("-s") && v.length > 2))
        ) {
          hasSource = true;
          continue;
        }
        if (!afterDashDash && v?.startsWith("-")) continue;
        positionals.push(a);
      }

      for (const p of positionals) {
        if (!p.value) continue;
        if (p.value === "." || p.value === "./" || p.value === ":/") {
          verdicts.push(
            makeVerdict(
              "local-destructive",
              ctx,
              "`git restore .` discards uncommitted working tree changes.",
            ),
          );
          continue;
        }
        const resolved = resolveRepoRelative(
          p.value,
          parsed.effectiveCwd,
          ctx.repoRoot,
          caseInsensitive,
        );
        if (resolved.relPath === ".") {
          verdicts.push(
            makeVerdict(
              "local-destructive",
              ctx,
              "`git restore` targeting the repository root discards uncommitted changes.",
            ),
          );
          continue;
        }
        if (hasSource && resolved.relPath !== null) {
          const cls = classifyProtectedPath(resolved.relPath, ctx.config, { caseInsensitive });
          if (cls.kind === "D" || cls.kind === "G") {
            verdicts.push(
              makeVerdict(
                "shell-write-protected",
                ctx,
                `Overwriting protected file '${resolved.relPath}' via 'git restore --source' is denied.`,
              ),
            );
          }
        }
      }
      break;
    }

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

    case "gc": {
      if (subArgs.some((a) => a.value === "--prune=now")) {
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
