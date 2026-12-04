// Structured `git push` policy evaluator (Plan 2.1.2 rows 1, 4, 5, 6, 7, 7b, 8, 9).
import type { ResolvedArg } from "../shell/types.ts";
import type { HookEvalContext, PushTargetInfo, RuleVerdict } from "../types.ts";
import {
  RULE_TABLE,
  getRuleDecision,
  isIntegrationBranch,
  isPilotBranch,
  isProtectedTag,
} from "./data.ts";

interface ParsedRefspec {
  readonly raw: string;
  readonly force: boolean;
  readonly isDelete: boolean;
  readonly src: string;
  readonly dst: string;
  readonly isTag: boolean;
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

export function evaluateGitPush(
  subArgs: readonly ResolvedArg[],
  ctx: HookEvalContext,
  verdicts: RuleVerdict[],
): void {
  let hasForceFlag = false;
  let hasDeleteFlag = false;
  let hasAllOrMirrorOrTags = false;
  const positionals: ResolvedArg[] = [];

  // Note: `--signed` is a boolean toggle (`--signed=if-asked` uses `=`), so it is NOT in valueFlags.
  const valueFlags = new Set(["--repo", "--receive-pack", "--exec", "-o", "--push-option"]);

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

  for (let k = 0; k < refspecArgs.length; k++) {
    const refArg = refspecArgs[k];
    if (!refArg) continue;

    // Recognize `git push <remote> tag <name>` syntax (shorthand for `refs/tags/<name>:refs/tags/<name>`)
    if (refArg.isStatic && refArg.value === "tag" && k + 1 < refspecArgs.length) {
      const tagArg = refspecArgs[k + 1];
      k++;
      if (!tagArg || !tagArg.isStatic || tagArg.value === null) {
        verdicts.push(
          makeVerdict(
            "git-push-bare",
            ctx,
            `Dynamic tag refspec '${tagArg?.raw ?? ""}' in git push cannot be verified statically.`,
          ),
        );
        continue;
      }
      evaluatePushTarget(
        {
          dstBranch: tagArg.value,
          isTag: true,
          isForce: hasForceFlag,
          isDelete: hasDeleteFlag,
        },
        ctx,
        verdicts,
      );
      continue;
    }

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
