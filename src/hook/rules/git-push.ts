// Structured `git push` policy evaluator (Plan 2.1.2 rows 1, 4, 5, 6, 7, 7b, 8, 9).
import { resolveLongOption } from "../shell/options.ts";
import type { ResolvedArg } from "../shell/types.ts";
import type { HookEvalContext, PushTargetInfo, RuleVerdict } from "../types.ts";
import {
  getIntegrationBranchPatterns,
  isIntegrationBranch,
  isPilotBranch,
  isProtectedTag,
  tagNameOf,
} from "./data.ts";
import { makeVerdict } from "./verdict.ts";

/**
 * Long options of `git push` that change what is pushed. git accepts any unambiguous prefix
 * (`--delet`, `--force-wi`, `--al`, `--m`), so a token that abbreviates one of these is read as it.
 */
const PUSH_LONG_OPTIONS: readonly string[] = [
  "--no-verify",
  "--force",
  "--force-with-lease",
  "--force-if-includes",
  "--delete",
  "--all",
  "--branches",
  "--mirror",
  "--tags",
  "--follow-tags",
  "--no-follow-tags",
  "--prune",
];
const PUSH_LONG_VALUE_OPTIONS: readonly string[] = [
  "--repo",
  "--receive-pack",
  "--exec",
  "--push-option",
];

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
  // The standalone colon is Git's matching refspec, including the forced form +:.
  if (s === ":") return { raw, force, isDelete: false, src: "", dst: s, isTag: false };
  const colonIdx = s.indexOf(":");
  if (colonIdx !== -1) {
    const src = s.slice(0, colonIdx);
    const dst = s.slice(colonIdx + 1);
    const isDelete = src === "";
    const isTag = tagNameOf(dst) !== null || tagNameOf(src) !== null;
    return { raw, force, isDelete, src, dst, isTag };
  }
  const isTag = tagNameOf(s) !== null || isProtectedTag(s);
  return { raw, force, isDelete: false, src: s, dst: s, isTag };
}

function evaluatePushTarget(
  target: PushTargetInfo,
  ctx: HookEvalContext,
  verdicts: RuleVerdict[],
): void {
  const dst = target.dstBranch;
  const isTag = Boolean(target.isTag) || tagNameOf(dst) !== null;

  if (dst === ":") {
    verdicts.push(
      makeVerdict(
        "git-push-all",
        ctx,
        "Pushing all matching branches can update protected branches and is denied.",
      ),
    );
    return;
  }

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

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * True when the static fragments of a partly dynamic destination name a protected branch:
 * `pilot/`, a `release/`-style prefix, or an integration branch as a whole path component.
 */
function fragmentsNameProtectedBranch(
  segments: readonly (string | null)[],
  ctx: HookEvalContext,
): boolean {
  const text = segments.map((seg) => seg ?? "\0").join("");
  if (text.includes("pilot/")) return true;
  for (const pattern of getIntegrationBranchPatterns(ctx.config)) {
    if (pattern.endsWith("/*")) {
      if (text.includes(pattern.slice(0, -1))) return true;
    } else if (new RegExp(`(?:^|[/:\\0])${escapeRegExp(pattern)}(?:$|\\0)`).test(text)) {
      return true;
    }
  }
  return false;
}

/**
 * A refspec argument that is not fully static (`"$(git rev-parse HEAD):refs/heads/main"`):
 * a static destination after the last static `:` is judged as such; a dynamic source may expand to
 * `+src` or to nothing (a deletion), so pilot branches are denied and other branches stay unresolved.
 */
function evaluateDynamicRefspec(
  refArg: ResolvedArg,
  force: boolean,
  isDelete: boolean,
  ctx: HookEvalContext,
  verdicts: RuleVerdict[],
): void {
  const segments = refArg.segments ?? [null];
  let colonSeg = -1;
  for (let k = segments.length - 1; k >= 0; k--) {
    if (segments[k]?.includes(":")) {
      colonSeg = k;
      break;
    }
  }
  const head = colonSeg === -1 ? null : (segments[colonSeg] ?? "");
  const dstSegments =
    colonSeg === -1
      ? segments
      : [head?.slice(head.lastIndexOf(":") + 1) ?? "", ...segments.slice(colonSeg + 1)];
  const dstStatic = colonSeg !== -1 && dstSegments.every((seg) => seg !== null);
  if (dstStatic) {
    const dst = dstSegments.join("");
    if (ctx.toolTargetIsRemote && (dst === "HEAD" || dst === "@")) {
      verdicts.push(remotePushDenial(ctx));
      return;
    }
    const srcForced = typeof segments[0] === "string" && (segments[0] ?? "").startsWith("+");
    if (dst.includes("*")) {
      verdicts.push(
        makeVerdict(
          "git-push-all",
          ctx,
          `Wildcard refspec '${refArg.raw}' pushes many refs at once.`,
        ),
      );
      return;
    }
    const target = {
      dstBranch: dst,
      isTag: tagNameOf(dst) !== null || (!dst.includes("/") && isProtectedTag(dst)),
      isForce: force || srcForced,
      isDelete,
    };
    if (isIntegrationBranch(dst, ctx.config) || target.isTag) {
      evaluatePushTarget(target, ctx, verdicts);
      return;
    }
    if (isPilotBranch(dst)) {
      verdicts.push(
        makeVerdict(
          "git-push-pilot-destructive",
          ctx,
          `Refspec '${refArg.raw}' has a dynamic source that may force-push or delete pilot branch '${dst}'.`,
        ),
      );
      return;
    }
    evaluatePushTarget(target, ctx, verdicts);
  } else if (ctx.toolTargetIsRemote) {
    verdicts.push(remotePushDenial(ctx));
    return;
  } else if (fragmentsNameProtectedBranch(dstSegments, ctx)) {
    verdicts.push(
      makeVerdict(
        "git-push-integration",
        ctx,
        `Dynamic refspec '${refArg.raw}' targets a protected branch name and is denied.`,
      ),
    );
    return;
  }
  verdicts.push(
    makeVerdict(
      "git-push-bare",
      ctx,
      `Dynamic refspec '${refArg.raw}' in git push cannot be verified statically.`,
    ),
  );
}

function remotePushDenial(ctx: HookEvalContext): RuleVerdict {
  return makeVerdict(
    "git-push-remote",
    ctx,
    "Cannot verify the remote workspace branch or push configuration. Use --no-follow-tags and an explicit destination such as HEAD:refs/heads/topic.",
  );
}

export function evaluateGitPush(
  subArgs: readonly ResolvedArg[],
  ctx: HookEvalContext,
  verdicts: RuleVerdict[],
  cwd: string | null,
): void {
  let hasForceFlag = false;
  let hasDeleteFlag = false;
  let hasAllOrMirrorOrTags = false;
  let hasPrune = false;
  let skipFollowTags = false;
  const positionals: ResolvedArg[] = [];
  let optionRemote: ResolvedArg | undefined;

  let afterDashDash = false;
  for (let i = 0; i < subArgs.length; i++) {
    const a = subArgs[i];
    const v = a?.value;
    if (!a) continue;
    if (!afterDashDash && v === "--") {
      afterDashDash = true;
      continue;
    }
    if (!afterDashDash && v?.startsWith("--")) {
      const option = resolveLongOption(v, PUSH_LONG_OPTIONS);
      if (option === "--no-verify") {
        verdicts.push(
          makeVerdict(
            "git-bypass-hooks",
            ctx,
            "Bypassing git push hooks with '--no-verify' is denied.",
          ),
        );
      } else if (option?.startsWith("--force")) {
        hasForceFlag = true;
      } else if (option === "--delete") {
        hasDeleteFlag = true;
      } else if (option === "--no-follow-tags") {
        skipFollowTags = true;
      } else if (option === "--prune") {
        hasPrune = true;
      } else if (option !== null) {
        hasAllOrMirrorOrTags = true;
      } else {
        const valueOption = resolveLongOption(v, PUSH_LONG_VALUE_OPTIONS);
        const equals = v.indexOf("=");
        if (valueOption === "--repo") {
          optionRemote = equals === -1 ? subArgs[i + 1] : { ...a, value: v.slice(equals + 1) };
        }
        if (equals === -1 && valueOption !== null) i++;
      }
      continue;
    }
    if (!afterDashDash && v?.startsWith("-") && v.length > 1) {
      // Short flags, also combined (`-f`, `-d`, `-fu`, `-df`); `-o <option>` takes a value.
      const flags = v.slice(1);
      if (flags.includes("f")) hasForceFlag = true;
      if (flags.includes("d")) hasDeleteFlag = true;
      if (flags.endsWith("o")) i++;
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
  if (hasPrune) {
    verdicts.push(
      makeVerdict(
        "git-push-all",
        ctx,
        "`git push --prune` deletes every remote branch without a local counterpart and is denied.",
      ),
    );
  }

  // `git push` (0 positionals) or `git push <remote>` (1 positional) -> bare push
  const refspecArgs = positionals.slice(1);
  const remote = positionals[0] ?? optionRemote;
  // Codex supplies the host cwd. Neither its refs nor its push config describe the target.
  if (ctx.toolTargetIsRemote && (refspecArgs.length === 0 || !skipFollowTags)) {
    verdicts.push(remotePushDenial(ctx));
    return;
  }
  const resolveTargets = (implicit: boolean): readonly PushTargetInfo[] | undefined => {
    if (!ctx.resolvePushTargets) return ctx.resolvedPushTargets;
    if (cwd === null || (remote && (!remote.isStatic || remote.value === null))) return undefined;
    return ctx.resolvePushTargets(cwd, remote?.value ?? null, implicit);
  };
  if (
    ctx.resolveFollowedTags &&
    cwd !== null &&
    (!remote || (remote.isStatic && remote.value !== null)) &&
    !hasAllOrMirrorOrTags &&
    !hasPrune &&
    !skipFollowTags
  ) {
    const sources: (string | null)[] = [];
    for (let i = 0; i < refspecArgs.length; i++) {
      const ref = refspecArgs[i];
      if (hasDeleteFlag) {
        sources.push("");
      } else if (!ref?.isStatic || ref.value === null) {
        sources.push(null);
      } else if (ref.value === "tag" && i + 1 < refspecArgs.length) {
        const name = refspecArgs[++i];
        sources.push(name?.isStatic && name.value !== null ? `refs/tags/${name.value}` : null);
      } else {
        sources.push(ref.value);
      }
    }
    const tags = ctx.resolveFollowedTags(
      cwd,
      remote?.value ?? null,
      sources.length ? sources : null,
    );
    if (tags === null) {
      verdicts.push(
        makeVerdict(
          "git-push-bare",
          ctx,
          "Git push could not verify which release tags would be followed.",
        ),
      );
    } else {
      for (const tag of tags) evaluatePushTarget(tag, ctx, verdicts);
    }
  }
  if (refspecArgs.length === 0) {
    const targets =
      ctx.resolvePushTargets && (hasAllOrMirrorOrTags || hasPrune)
        ? undefined
        : resolveTargets(true);
    if (targets && targets.length > 0) {
      for (const target of targets) {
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
        if (ctx.toolTargetIsRemote) {
          verdicts.push(remotePushDenial(ctx));
          continue;
        }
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
      evaluateDynamicRefspec(refArg, hasForceFlag, hasDeleteFlag, ctx, verdicts);
      continue;
    }

    const spec = parseRefspec(refArg.value);
    // Wildcard refspecs (`refs/heads/*:refs/heads/*`, `refs/tags/*`) push many refs, like `--all`.
    if (spec.src.includes("*") || spec.dst.includes("*")) {
      verdicts.push(
        makeVerdict(
          "git-push-all",
          ctx,
          `Wildcard refspec '${spec.raw}' pushes many refs at once (like \`--all\` / \`--tags\`) and is denied.`,
        ),
      );
      continue;
    }
    const isHeadRef = spec.dst === "HEAD" || spec.dst === "@";
    if (isHeadRef) {
      if (ctx.toolTargetIsRemote) {
        verdicts.push(remotePushDenial(ctx));
        continue;
      }
      const targets = resolveTargets(false);
      if (targets && targets.length > 0) {
        for (const target of targets) {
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
