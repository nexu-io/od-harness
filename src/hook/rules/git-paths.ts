// git subcommands that overwrite, remove or move working-tree paths: `checkout`, `restore`,
// `rm` and `mv` (Plan 2.1.2 rows 15 and 16; review I1 for `rm`/`mv`).
import { classifyProtectedPath, resolveRepoRelative } from "../paths.ts";
import type { ResolvedArg } from "../shell/types.ts";
import type { HookEvalContext, RuleVerdict } from "../types.ts";
import { makeVerdict } from "./verdict.ts";

const CHECKOUT_VALUE_FLAGS = new Set([
  "-b",
  "-B",
  "--orphan",
  "--conflict",
  "--pathspec-from-file",
  "-U",
  "--unified",
]);

export interface GitPathContext {
  readonly cwd: string;
  readonly cwdUnknown: boolean;
  readonly caseInsensitive: boolean;
}

function collectCheckoutPositionals(args: readonly ResolvedArg[]): ResolvedArg[] {
  const out: ResolvedArg[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const v = a?.value;
    if (!a) continue;
    if (v) {
      if (CHECKOUT_VALUE_FLAGS.has(v)) {
        i++;
        continue;
      }
      if (v.startsWith("-")) continue;
    }
    out.push(a);
  }
  return out;
}

function checkRepoRootOrProtected(
  p: ResolvedArg,
  verb: string,
  protectedCheck: boolean,
  pc: GitPathContext,
  ctx: HookEvalContext,
  verdicts: RuleVerdict[],
): void {
  if (!p.value) return;
  if (p.value === "." || p.value === "./" || p.value === ":/") {
    verdicts.push(
      makeVerdict(
        "local-destructive",
        ctx,
        `\`git ${verb} .\` discards uncommitted working tree changes.`,
      ),
    );
    return;
  }
  const resolved = resolveRepoRelative(p.value, pc.cwd, ctx.repoRoot, pc.caseInsensitive);
  if (resolved.relPath === ".") {
    verdicts.push(
      makeVerdict(
        "local-destructive",
        ctx,
        `\`git ${verb}\` targeting the repository root discards uncommitted changes.`,
      ),
    );
    return;
  }
  if (!protectedCheck || resolved.relPath === null) return;
  const cls = classifyProtectedPath(resolved.relPath, ctx.config, {
    caseInsensitive: pc.caseInsensitive,
  });
  if (cls.kind === "D" || cls.kind === "G") {
    verdicts.push(
      makeVerdict(
        "shell-write-protected",
        ctx,
        `Overwriting protected file '${resolved.relPath}' via 'git ${verb}' is denied. ${cls.reason ?? ""}`,
      ),
    );
  }
}

export function evaluateGitCheckout(
  subArgs: readonly ResolvedArg[],
  pc: GitPathContext,
  ctx: HookEvalContext,
  verdicts: RuleVerdict[],
): void {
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
    const pos = collectCheckoutPositionals(subArgs);
    // `git checkout .` or `git checkout <rev> <file...>`
    if (pos.length === 1 && (pos[0]?.value === "." || pos[0]?.value === "./")) {
      checks = pos;
    } else if (pos.length >= 2) {
      checks = pos.slice(1);
    } else {
      checks = [];
    }
  }
  for (const p of checks) checkRepoRootOrProtected(p, "checkout", true, pc, ctx, verdicts);
}

export function evaluateGitRestore(
  subArgs: readonly ResolvedArg[],
  pc: GitPathContext,
  ctx: HookEvalContext,
  verdicts: RuleVerdict[],
): void {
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
  for (const p of positionals) checkRepoRootOrProtected(p, "restore", hasSource, pc, ctx, verdicts);
}

/** `git rm` and `git mv` on D-class or G-class paths are shell writes (row 16). */
export function evaluateGitRmMv(
  sub: "rm" | "mv",
  subArgs: readonly ResolvedArg[],
  pc: GitPathContext,
  ctx: HookEvalContext,
  verdicts: RuleVerdict[],
): void {
  const paths: ResolvedArg[] = [];
  let recursive = sub === "mv";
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
      if (v === "--pathspec-from-file") i++;
      if (v === "-r" || (/^-[a-zA-Z]+$/.test(v) && v.includes("r"))) recursive = true;
      continue;
    }
    paths.push(a);
  }
  for (const p of paths) {
    if (!p.isStatic || p.value === null) continue;
    const resolved = resolveRepoRelative(p.value, pc.cwd, ctx.repoRoot, pc.caseInsensitive);
    if (resolved.relPath === null) continue;
    const cls = classifyProtectedPath(resolved.relPath, ctx.config, {
      caseInsensitive: pc.caseInsensitive,
      recursiveRemovalOrMove: recursive,
    });
    if (cls.kind === "D" || cls.kind === "G") {
      verdicts.push(
        makeVerdict(
          "shell-write-protected",
          ctx,
          `Removing or moving protected path '${resolved.relPath}' via 'git ${sub}' is denied. ${cls.reason ?? ""}`,
        ),
      );
    }
  }
}
