// Structured git command policy evaluator (Plan 2.1.2 rows 1, 3, 4, 5, 6, 7, 7b, 8, 9, 15, 16).
import {
  classifyProtectedPath,
  isCaseInsensitivePlatform,
  joinPaths,
  resolveRepoRelative,
} from "../paths.ts";
import type { AnalyzedCommand, ResolvedArg } from "../shell/types.ts";
import type { HookEvalContext, PushTargetInfo, RuleVerdict } from "../types.ts";
import {
  RULE_TABLE,
  getRuleDecision,
  isGitCKeyAllowed,
  isIntegrationBranch,
  isPilotBranch,
  isProtectedTag,
} from "./data.ts";

interface ParsedGitCommand {
  readonly subcommand: string | null;
  readonly subArgs: readonly ResolvedArg[];
  readonly effectiveCwd: string;
  readonly cwdUnknown: boolean;
  readonly configPairs: readonly { readonly key: string; readonly raw: string }[];
  readonly configEnvs: readonly { readonly key: string; readonly raw: string }[];
}

function makeVerdict(ruleId: string, ctx: HookEvalContext, reason: string): RuleVerdict {
  const def = RULE_TABLE[ruleId];
  return {
    ruleId,
    row: def?.row ?? "?",
    decision: getRuleDecision(ruleId, ctx.agent),
    reason,
  };
}

function hasShortFlag(args: readonly ResolvedArg[], flagChar: string): boolean {
  for (const a of args) {
    const v = a.value;
    if (v === "--") break;
    if (v && v.startsWith("-") && !v.startsWith("--") && v.length > 1) {
      if (v.slice(1).includes(flagChar)) return true;
    }
  }
  return false;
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
    // Single flag like `--no-pager`, `--bare`, `--git-dir=...`, `--work-tree=...`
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

interface ParsedRefspec {
  readonly raw: string;
  readonly force: boolean;
  readonly isDelete: boolean;
  readonly src: string;
  readonly dst: string;
  readonly isTag: boolean;
}

function parseRefspec(raw: string): ParsedRefspec {
  let s = raw;
  let force = false;
  if (s.startsWith("+")) {
    force = true;
    s = s.slice(1);
  }
  const colonIdx = s.indexOf(":");
  if (colonIdx !== -1) {
    const src = s.slice(0, colonIdx);
    const dst = s.slice(colonIdx + 1);
    const isDelete = src === "";
    const isTag = dst.startsWith("refs/tags/") || src.startsWith("refs/tags/");
    return { raw, force, isDelete, src, dst, isTag };
  }
  const isTag = s.startsWith("refs/tags/") || isProtectedTag(s);
  return { raw, force, isDelete: false, src: s, dst: s, isTag };
}

function evaluatePushTarget(
  target: PushTargetInfo,
  ctx: HookEvalContext,
  verdicts: RuleVerdict[],
): void {
  const dst = target.dstBranch;
  const isTag = Boolean(target.isTag) || dst.startsWith("refs/tags/");

  if (isTag && isProtectedTag(dst, isTag)) {
    verdicts.push(
      makeVerdict(
        "publish-or-tag",
        ctx,
        `Pushing or deleting release tag '${dst}' is denied by repository policy.`,
      ),
    );
    return;
  }

  if (isIntegrationBranch(dst, ctx.config)) {
    verdicts.push(
      makeVerdict(
        "git-push-integration",
        ctx,
        `Pushing to integration branch '${dst}' is denied. Open a pull request from a feature branch instead.`,
      ),
    );
    return;
  }

  if (isPilotBranch(dst)) {
    if (target.isForce || target.isDelete) {
      verdicts.push(
        makeVerdict(
          "git-push-pilot-destructive",
          ctx,
          `Force-pushing or deleting pilot branch '${dst}' is denied.`,
        ),
      );
    } else {
      verdicts.push(
        makeVerdict(
          "git-push-pilot",
          ctx,
          `Pushing to pilot branch '${dst}' requires explicit confirmation.`,
        ),
      );
    }
    return;
  }

  if (target.isForce) {
    verdicts.push(
      makeVerdict(
        "git-push-force",
        ctx,
        `Force-pushing to branch '${dst}' rewrites remote history and requires confirmation.`,
      ),
    );
  }
}

function evaluateGitPush(
  subArgs: readonly ResolvedArg[],
  ctx: HookEvalContext,
  verdicts: RuleVerdict[],
): void {
  let hasForceFlag = false;
  let hasDeleteFlag = false;
  let hasAllOrMirrorOrTags = false;
  const positionals: ResolvedArg[] = [];

  const valueFlags = new Set([
    "--repo",
    "--receive-pack",
    "--exec",
    "-o",
    "--push-option",
    "--signed",
  ]);

  let afterDashDash = false;
  for (let i = 0; i < subArgs.length; i++) {
    const a = subArgs[i];
    const v = a?.value;
    if (!a) continue;
    if (!afterDashDash && v === "--") {
      afterDashDash = true;
      continue;
    }
    if (!afterDashDash && v?.startsWith("-")) {
      if (v === "--no-verify") {
        verdicts.push(
          makeVerdict(
            "git-bypass-hooks",
            ctx,
            "Bypassing git push hooks with '--no-verify' is denied.",
          ),
        );
        continue;
      }
      if (
        v === "-f" ||
        v === "--force" ||
        v === "--force-with-lease" ||
        v.startsWith("--force-with-lease=") ||
        v === "--force-if-includes"
      ) {
        hasForceFlag = true;
        continue;
      }
      if (v === "-d" || v === "--delete") {
        hasDeleteFlag = true;
        continue;
      }
      if (
        v === "--all" ||
        v === "--branches" ||
        v === "--mirror" ||
        v === "--tags" ||
        v === "--follow-tags"
      ) {
        hasAllOrMirrorOrTags = true;
        continue;
      }
      // Check combined short flags (e.g. `-fu`, `-df`)
      if (!v.startsWith("--") && v.length > 2) {
        const flags = v.slice(1);
        if (flags.includes("f")) hasForceFlag = true;
        if (flags.includes("d")) hasDeleteFlag = true;
        continue;
      }
      if (valueFlags.has(v)) {
        i++;
        continue;
      }
      continue;
    }
    positionals.push(a);
  }

  if (hasAllOrMirrorOrTags) {
    verdicts.push(
      makeVerdict(
        "git-push-all",
        ctx,
        "Pushing all refs (`--all`, `--mirror`, `--tags`, or `--follow-tags`) is denied.",
      ),
    );
  }

  // `git push` (0 positionals) or `git push <remote>` (1 positional) -> bare push
  const refspecArgs = positionals.slice(1);
  if (refspecArgs.length === 0) {
    if (ctx.resolvedPushTargets && ctx.resolvedPushTargets.length > 0) {
      for (const target of ctx.resolvedPushTargets) {
        evaluatePushTarget(
          {
            ...target,
            isForce: Boolean(target.isForce) || hasForceFlag,
            isDelete: Boolean(target.isDelete) || hasDeleteFlag,
          },
          ctx,
          verdicts,
        );
      }
    } else if (!hasAllOrMirrorOrTags) {
      verdicts.push(
        makeVerdict(
          "git-push-bare",
          ctx,
          "Bare `git push` target branch could not be resolved statically; specify an explicit feature branch refspec or confirm the push.",
        ),
      );
    }
    return;
  }

  for (const refArg of refspecArgs) {
    if (!refArg.isStatic || refArg.value === null) {
      verdicts.push(
        makeVerdict(
          "git-push-bare",
          ctx,
          `Dynamic refspec '${refArg.raw}' in git push cannot be verified statically.`,
        ),
      );
      continue;
    }

    const spec = parseRefspec(refArg.value);
    const isHeadRef = spec.dst === "HEAD" || spec.dst === "@";
    if (isHeadRef) {
      if (ctx.resolvedPushTargets && ctx.resolvedPushTargets.length > 0) {
        for (const target of ctx.resolvedPushTargets) {
          evaluatePushTarget(
            {
              ...target,
              isForce: Boolean(target.isForce) || hasForceFlag || spec.force,
              isDelete: Boolean(target.isDelete) || hasDeleteFlag || spec.isDelete,
            },
            ctx,
            verdicts,
          );
        }
      } else {
        verdicts.push(
          makeVerdict(
            "git-push-bare",
            ctx,
            `Pushing '${spec.raw}' resolves to the current HEAD branch, which cannot be verified without git state.`,
          ),
        );
      }
      continue;
    }

    // Check `git push origin v1` (explicit tag without `refs/tags/`)
    const isTagSpec = spec.isTag || (!spec.dst.includes("/") && isProtectedTag(spec.dst));
    evaluatePushTarget(
      {
        dstBranch: spec.dst,
        isTag: isTagSpec,
        isForce: hasForceFlag || spec.force,
        isDelete: hasDeleteFlag || spec.isDelete,
      },
      ctx,
      verdicts,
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
      const noVerify = subArgs.some((a) => a.value === "--no-verify") || hasShortFlag(subArgs, "n");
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
      if (subArgs.some((a) => a.value === "--no-verify")) {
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

    case "config": {
      const isReadOnly = subArgs.some(
        (a) =>
          a.value === "--get" ||
          a.value === "--get-all" ||
          a.value === "--get-regexp" ||
          a.value === "--list" ||
          a.value === "-l",
      );
      const touchesHooksPath = subArgs.some((a) => a.value?.toLowerCase() === "core.hookspath");
      if (touchesHooksPath && !isReadOnly) {
        verdicts.push(
          makeVerdict(
            "git-bypass-hooks",
            ctx,
            "Modifying 'core.hooksPath' via 'git config' is denied.",
          ),
        );
      }
      break;
    }

    case "push":
      evaluateGitPush(subArgs, ctx, verdicts);
      break;

    case "tag": {
      const isForce = subArgs.some((a) => a.value === "--force") || hasShortFlag(subArgs, "f");
      const isDelete = subArgs.some((a) => a.value === "--delete") || hasShortFlag(subArgs, "d");
      if (isForce || isDelete) {
        const tagNames = subArgs.filter((a) => a.value && !a.value.startsWith("-"));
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
      const pathArgs = dashDashIdx !== -1 ? subArgs.slice(dashDashIdx + 1) : [];
      const allPos = subArgs.filter((a) => a.value && !a.value.startsWith("-"));
      // `git checkout -- .` or `git checkout .`
      const checks =
        pathArgs.length > 0
          ? pathArgs
          : allPos.length === 1 && allPos[0]?.value === "."
            ? allPos
            : [];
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
      const hasSource = subArgs.some(
        (a) => a.value === "--source" || a.value === "-s" || a.value?.startsWith("--source="),
      );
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
          i++;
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
        if (hasSource) {
          const resolved = resolveRepoRelative(
            p.value,
            parsed.effectiveCwd,
            ctx.repoRoot,
            caseInsensitive,
          );
          if (resolved.relPath !== null) {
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
      // Opaque bulk write covering repo root (Plan 2.1.3)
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
