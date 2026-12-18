// Structured `git push` policy evaluator (Plan 2.1.2 rows 1, 4, 5, 6, 7, 7b, 8, 9).
import { resolveLongOption } from "../shell/options.ts";
import type { ResolvedArg } from "../shell/types.ts";
import type { HookEvalContext, PushTargetInfo, RuleVerdict } from "../types.ts";
import {
  getIntegrationBranchPatterns,
  isIntegrationBranch,
  isPilotBranch,
  isProtectedTag,
  mayBeReleaseTag,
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
  "--dry-run",
  "--no-dry-run",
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
  "--recurse-submodules",
  "--exec",
  "--push-option",
];

const DYNAMIC_TAG_REASON =
  "A dynamic tag destination may write a release tag. Specify a non-release tag explicitly.";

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
function fragmentsNameProtectedBranch(text: string, ctx: HookEvalContext): boolean {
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
  // Preserve unknown pieces as separators. Only a literal colon proves a destination.
  const text = segments
    .map((seg) => seg ?? "\0")
    .join("")
    .replace(/^\+/, "");
  const colon = text.lastIndexOf(":");
  const destination = text.slice(colon + 1);
  const src = colon === -1 ? text : text.slice(0, colon);
  const tagSource = /^(?:refs\/)?tags\//.test(src);
  const explicitTag = /^(?:refs\/)?tags\//.test(destination);
  const tagDestination = explicitTag || (tagSource && !destination.startsWith("refs/"));
  const dynamic = destination.includes("\0");
  if (
    dynamic &&
    (tagDestination || (!destination.includes("/") && /^v\d/.test(destination))) &&
    mayBeReleaseTag(null, destination.split("\0")[0])
  ) {
    verdicts.push(makeVerdict("publish-or-tag", ctx, DYNAMIC_TAG_REASON));
    return;
  }
  const dstStatic = colon !== -1 && !dynamic;
  if (dstStatic) {
    const dst = destination;
    if (ctx.toolTargetIsRemote && (dst === "HEAD" || dst === "@")) {
      verdicts.push(remotePushDenial(ctx));
      return;
    }
    const srcForced = typeof segments[0] === "string" && (segments[0] ?? "").startsWith("+");
    if (dst === "") {
      // `src:` with a source is an invalid refspec; only `:` or `+:` (matching) can succeed.
      verdicts.push(
        makeVerdict(
          "git-push-all",
          ctx,
          `Refspec '${refArg.raw}' has an empty destination: it can only expand to the matching refspec ':', which pushes every matching branch.`,
        ),
      );
      return;
    }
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
      isTag:
        tagNameOf(dst) !== null ||
        ((tagDestination || !dst.includes("/")) && isProtectedTag(dst, tagDestination)),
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
  } else if (fragmentsNameProtectedBranch(destination, ctx)) {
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
  let dryRun = false;
  let hasForceFlag = false;
  let hasDeleteFlag = false;
  let hasAllOrMirrorOrTags = false;
  let hasPrune = false;
  let skipFollowTags = false;
  // `--receive-pack` / `--exec` run a program on the remote side even for a preview.
  let remoteProgram = false;
  const positionals: ResolvedArg[] = [];
  let optionRemote: ResolvedArg | undefined;

  let afterDashDash = false;
  for (let i = 0; i < subArgs.length; i++) {
    const a = subArgs[i];
    const v = a?.value;
    if (!a) continue;
    if (!afterDashDash && (v === "--" || v === "--end-of-options")) {
      afterDashDash = true;
      continue;
    }
    const prefix = a.segments?.[0] ?? "";
    if (!afterDashDash && v === null && prefix.startsWith("--") && prefix.includes("=")) {
      const option = resolveLongOption(prefix, PUSH_LONG_VALUE_OPTIONS);
      if (option === "--repo") optionRemote = a;
      if (option === "--receive-pack" || option === "--exec") remoteProgram = true;
      if (option || resolveLongOption(prefix, ["--signed"])) continue;
      if (resolveLongOption(prefix, PUSH_LONG_OPTIONS)?.startsWith("--force")) {
        hasForceFlag = true;
        continue;
      }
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
      } else if (option === "--dry-run" || option === "--no-dry-run") {
        // Git takes no value here. Only a real flag can establish a preview.
        dryRun = option === "--dry-run" && !v.includes("=");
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
        if (valueOption === "--receive-pack" || valueOption === "--exec") remoteProgram = true;
        if (equals === -1 && valueOption !== null) i++;
      }
      continue;
    }
    const short = v ?? prefix;
    if (!afterDashDash && (v ? v.startsWith("-") && v.length > 1 : /^-[vqdnfu46]*o/.test(short))) {
      // Everything after -o is its value, including any dynamic suffix.
      const option = short.indexOf("o");
      const flags = short.slice(1, option < 0 ? undefined : option);
      if (flags.includes("n")) dryRun = true;
      if (flags.includes("f")) hasForceFlag = true;
      if (flags.includes("d")) hasDeleteFlag = true;
      if (v && option === v.length - 1) i++;
      continue;
    }
    positionals.push(a);
  }

  // An expansion could supply --no-dry-run or consume -n as an option value, and a preview still
  // runs a --receive-pack / --exec program. Keep independent denials such as --no-verify.
  if (dryRun && !remoteProgram && subArgs.every((arg) => arg.isStatic)) return;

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
  const mappedDestinations = new Map<number, string>();
  function checkFollowedTags(): void {
    if (
      !ctx.resolveFollowedTags ||
      hasAllOrMirrorOrTags ||
      hasPrune ||
      skipFollowTags ||
      verdicts.some((verdict) => verdict.decision === "deny")
    )
      return;
    const sources: (string | null)[] = [];
    for (let i = 0; i < refspecArgs.length; i++) {
      const ref = refspecArgs[i];
      if (hasDeleteFlag) {
        sources.push("");
      } else if (!ref?.isStatic || ref.value === null) {
        // A dynamic destination can still have a known source.
        const prefix = ref?.segments?.[0];
        sources.push(prefix?.includes(":") ? prefix.slice(0, prefix.indexOf(":") + 1) : null);
      } else if (ref.value === "tag" && i + 1 < refspecArgs.length) {
        const name = refspecArgs[++i];
        sources.push(name?.isStatic && name.value !== null ? `refs/tags/${name.value}` : null);
      } else {
        const dest = mappedDestinations.get(i);
        sources.push(dest ? `${ref.value}:${dest}` : ref.value);
      }
    }
    const tags =
      cwd === null
        ? null
        : ctx.resolveFollowedTags(
            cwd,
            remote && (!remote.isStatic || remote.value === null)
              ? undefined
              : (remote?.value ?? null),
            sources.length ? sources : null,
          );
    if (tags === null) {
      verdicts.push(
        makeVerdict(
          "publish-or-tag",
          ctx,
          "Git push cannot verify followed release tags. Specify the directory, remote and source explicitly or use --no-follow-tags for a branch push.",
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
    checkFollowedTags();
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
        const protectedTag = !tagArg || mayBeReleaseTag(tagArg.value, tagArg.segments?.[0]);
        verdicts.push(
          makeVerdict(
            protectedTag ? "publish-or-tag" : "git-push-bare",
            ctx,
            protectedTag
              ? DYNAMIC_TAG_REASON
              : `Dynamic tag refspec '${tagArg?.raw ?? ""}' in git push cannot be verified statically.`,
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

    // Git can map `git push origin topic` to another destination through the host's config.
    if (!spec.raw.includes(":") && !hasDeleteFlag) {
      if (ctx.toolTargetIsRemote) {
        verdicts.push(remotePushDenial(ctx));
        continue;
      }
      if (ctx.resolveMappedTarget) {
        const mapped =
          cwd === null
            ? undefined
            : ctx.resolveMappedTarget(
                cwd,
                remote && (!remote.isStatic || remote.value === null)
                  ? undefined
                  : (remote?.value ?? null),
                spec.raw,
              );
        if (mapped === undefined) {
          verdicts.push(
            makeVerdict(
              "git-push-mapped",
              ctx,
              `Git push configuration can map '${spec.raw}' to a destination the hook cannot verify. Push with an explicit destination such as HEAD:refs/heads/<branch>, or the full ref your remote expects (for example HEAD:refs/for/<branch>).`,
            ),
          );
          continue;
        }
        if (mapped) {
          // The followed tag check must replace the mapped destination, not the source's namesake.
          mappedDestinations.set(k, mapped.ref);
          const isTag = mapped.ref.startsWith("refs/tags/");
          evaluatePushTarget(
            {
              dstBranch: isTag ? mapped.ref : mapped.ref.slice("refs/heads/".length),
              isTag,
              isForce: mapped.force || hasForceFlag || spec.force,
            },
            ctx,
            verdicts,
          );
        }
      }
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
  checkFollowedTags();
}
