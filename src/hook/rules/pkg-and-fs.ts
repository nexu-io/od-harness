// Baseline/harness commands, destructive `rm`, bulk writes, and write-target rules (Plan 2.1.2 rows 14, 15, 16, 20, 23).
import { classifyProtectedGlob, globMeetsPattern } from "../path-globs.ts";
import {
  classifyProtectedPath,
  findProtectedLiteralMention,
  isAbsolutePath,
  isCaseInsensitivePlatform,
  normalizePath,
  resolveRepoRelative,
} from "../paths.ts";
import { inlineCodeWrites, literalInlineWriteTargets } from "../shell/inline-code.ts";
import type { AnalyzedCommand, AnalyzedWriteTarget, ResolvedArg } from "../shell/types.ts";
import type { HookEvalContext, RuleVerdict } from "../types.ts";
import { makeVerdict } from "./verdict.ts";

export function evaluateOxlintOrHarnessCommand(
  cmd: AnalyzedCommand,
  ctx: HookEvalContext,
  verdicts: RuleVerdict[],
): void {
  if (cmd.name === "oxlint") {
    const hasSuppress = cmd.args.some((a) => a.value !== null && a.value.startsWith("--suppress"));
    if (hasSuppress) {
      verdicts.push(
        makeVerdict(
          "write-baseline",
          ctx,
          "Writing lint suppressions with `oxlint --suppress*` is denied. Fix the findings instead; only `oxlint --prune-suppressions` is allowed.",
        ),
      );
    }
    return;
  }

  if (cmd.name === "od-harness") {
    const sub = cmd.args[0]?.value;
    const second = cmd.args[1]?.value;
    if (sub === "size" && cmd.args.some((a) => a.value === "--init")) {
      verdicts.push(
        makeVerdict(
          "write-baseline",
          ctx,
          "Creating or resetting the file-size baseline with `od-harness size --init` is denied. Only `od-harness size --update` is allowed.",
        ),
      );
      return;
    }
    const isCheckOnly = cmd.args.some((a) => a.value === "--check");
    if (sub === "init" && !isCheckOnly) {
      verdicts.push(
        makeVerdict(
          "harness-regen",
          ctx,
          "`od-harness init` regenerates repository agent configuration files.",
        ),
      );
      return;
    }
    if (sub === "agents" && second === "sync" && !isCheckOnly) {
      verdicts.push(
        makeVerdict(
          "harness-regen",
          ctx,
          "`od-harness agents sync` rewrites managed instruction blocks.",
        ),
      );
    }
  }
}

/**
 * Repository-relative pattern of a glob target, or `null` outside the repository. Under an unknown
 * working directory a relative glob is read from the repository root.
 */
function repoRelativeGlob(
  pattern: string,
  cwd: string,
  cwdUnknown: boolean,
  ctx: HookEvalContext,
  caseInsensitive: boolean,
): string | null {
  const rel =
    cwdUnknown && !isAbsolutePath(pattern)
      ? normalizePath(pattern)
      : resolveRepoRelative(pattern, cwd, ctx.repoRoot, caseInsensitive).relPath;
  return rel === null || rel === "." || rel.startsWith("..") ? null : rel;
}

/**
 * True when a glob can name a `node_modules` directory or its pnpm store, or all of a `node_modules`
 * (`node_modules/*`). A bare `*` as the last segment only counts when its parent is `node_modules`
 * or it sits at the root: `packages/*` and `dist/*` do not remove the root `node_modules`.
 */
function globNamesNodeModules(rel: string, ci: boolean): boolean {
  const slash = rel.lastIndexOf("/");
  const last = rel.slice(slash + 1);
  const parent = slash === -1 ? "" : rel.slice(0, slash);
  if (/^[*?]+$/.test(last)) {
    return parent === ""
      ? globMeetsPattern(rel, "node_modules", ci)
      : globMeetsPattern(parent, "**/node_modules", ci);
  }
  return ["**/node_modules", "**/node_modules/.pnpm"].some((dir) => globMeetsPattern(rel, dir, ci));
}

/** Rows 15 and 23 for a recursive `rm` or a `mv` source with a glob (`rm -rf ./*`, `node_modul?s`). */
function evaluateGlobRemoval(
  arg: ResolvedArg,
  cmd: AnalyzedCommand,
  ctx: HookEvalContext,
  verdicts: RuleVerdict[],
): void {
  const ci = isCaseInsensitivePlatform(ctx.platform);
  const pattern = arg.glob?.pattern;
  if (pattern === null || pattern === undefined) return;
  const rel = repoRelativeGlob(pattern, cmd.cwd, cmd.cwdUnknown, ctx, ci);
  if (rel === null) return;
  if (cmd.name === "rm" && !rel.includes("/") && /^[*?.]*\*[*?.]*$/.test(rel)) {
    verdicts.push(
      makeVerdict(
        "local-destructive",
        ctx,
        `\`rm -r ${arg.raw}\` removes every entry of the repository root.`,
      ),
    );
  }
  if (cmd.name === "rm" && globMeetsPattern(rel, ".git", ci)) {
    verdicts.push(
      makeVerdict(
        "local-destructive",
        ctx,
        `\`rm -r ${arg.raw}\` can remove \`.git\` and its history.`,
      ),
    );
  }
  if (globNamesNodeModules(rel, ci)) {
    verdicts.push(
      makeVerdict(
        "disable-harness-rm-node-modules",
        ctx,
        `'${cmd.name} ${arg.raw}' can remove \`node_modules\`, which removes the installed \`@opendesignai/harness\` package and disables hooks.`,
      ),
    );
  }
}

export function evaluateRmAndBulkWriteCommands(
  cmd: AnalyzedCommand,
  ctx: HookEvalContext,
  verdicts: RuleVerdict[],
): void {
  const caseInsensitive = isCaseInsensitivePlatform(ctx.platform);

  if (cmd.name === "rm") {
    let recursive = false;
    const targets: ResolvedArg[] = [];
    let afterDashDash = false;
    for (const a of cmd.args) {
      if (!afterDashDash && a.value === "--") {
        afterDashDash = true;
        continue;
      }
      if (!afterDashDash && a.value?.startsWith("-")) {
        if (a.value === "--recursive" || (!a.value.startsWith("--") && /[rR]/.test(a.value))) {
          recursive = true;
        }
        continue;
      }
      targets.push(a);
    }

    if (recursive) {
      for (const t of targets) {
        if (t.glob) evaluateGlobRemoval(t, cmd, ctx, verdicts);
        if (!t.isStatic || t.value === null) continue;
        const resolved = resolveRepoRelative(t.value, cmd.cwd, ctx.repoRoot, caseInsensitive);
        const rel = resolved.relPath;
        const lowerRel = rel ? (caseInsensitive ? rel.toLowerCase() : rel) : null;
        if (lowerRel === ".") {
          verdicts.push(
            makeVerdict(
              "local-destructive",
              ctx,
              "Recursively removing the repository root (`rm -r .`) is destructive.",
            ),
          );
        } else if (lowerRel === ".git") {
          verdicts.push(
            makeVerdict(
              "local-destructive",
              ctx,
              "`rm -rf .git` permanently destroys git repository history and configuration.",
            ),
          );
        } else if (
          lowerRel === "node_modules/@opendesignai/*" ||
          lowerRel?.endsWith("/node_modules/@opendesignai/*")
        ) {
          verdicts.push(
            makeVerdict(
              "shell-write-protected",
              ctx,
              "Removing `node_modules/@opendesignai/*` removes the installed `@opendesignai/harness` package and is denied.",
            ),
          );
        } else if (
          lowerRel === "node_modules" ||
          lowerRel?.endsWith("/node_modules") ||
          lowerRel === "node_modules/.pnpm" ||
          lowerRel?.endsWith("/node_modules/.pnpm") ||
          lowerRel === "node_modules/*" ||
          lowerRel?.endsWith("/node_modules/*")
        ) {
          verdicts.push(
            makeVerdict(
              "disable-harness-rm-node-modules",
              ctx,
              "Removing `node_modules` removes the installed `@opendesignai/harness` package and disables hooks. Use `npm ci` or `pnpm install --frozen-lockfile` instead.",
            ),
          );
        }
      }
    }
    return;
  }

  if (cmd.name === "mv") {
    const valueFlags = new Set(["-t", "--target-directory", "-S", "--suffix", "--backup"]);
    let hasTargetDir = false;
    const positionals: ResolvedArg[] = [];
    let afterDashDash = false;
    for (let i = 0; i < cmd.args.length; i++) {
      const a = cmd.args[i];
      const v = a?.value;
      if (!a) continue;
      if (!afterDashDash && v === "--") {
        afterDashDash = true;
        continue;
      }
      if (!afterDashDash && v) {
        if (v === "-t" || v === "--target-directory") {
          hasTargetDir = true;
          i++;
          continue;
        }
        if (v.startsWith("-t") || v.startsWith("--target-directory=")) {
          hasTargetDir = true;
          continue;
        }
        if (valueFlags.has(v)) {
          i++;
          continue;
        }
        if (v.startsWith("-")) continue;
      }
      positionals.push(a);
    }
    const sources = hasTargetDir ? positionals : positionals.slice(0, -1);
    for (const s of sources) {
      if (s.glob) evaluateGlobRemoval(s, cmd, ctx, verdicts);
      if (!s.isStatic || s.value === null) continue;
      const resolved = resolveRepoRelative(s.value, cmd.cwd, ctx.repoRoot, caseInsensitive);
      const rel = resolved.relPath;
      const lowerRel = rel ? (caseInsensitive ? rel.toLowerCase() : rel) : null;
      if (lowerRel === "node_modules" || lowerRel?.endsWith("/node_modules")) {
        verdicts.push(
          makeVerdict(
            "disable-harness-rm-node-modules",
            ctx,
            "Moving `node_modules` removes the installed `@opendesignai/harness` package and disables hooks.",
          ),
        );
      }
    }
    return;
  }

  if (cmd.name === "patch") {
    const isDryRun = cmd.args.some((a) => a.value === "--dry-run");
    if (!isDryRun) {
      let dir = ".";
      for (let i = 0; i < cmd.args.length; i++) {
        if (cmd.args[i]?.value === "-d" || cmd.args[i]?.value === "--directory") {
          dir = cmd.args[i + 1]?.value ?? ".";
          i++;
        }
      }
      const resolved = resolveRepoRelative(dir, cmd.cwd, ctx.repoRoot, caseInsensitive);
      if (cmd.cwdUnknown || resolved.relPath === "." || resolved.outsideRepo) {
        verdicts.push(
          makeVerdict(
            "shell-opaque-write",
            ctx,
            "`patch` performs an opaque multi-file write covering the repository root.",
          ),
        );
      }
    }
    return;
  }

  if (cmd.name === "unzip") {
    const isListOnly = cmd.args.some(
      (a) => a.value === "-l" || a.value === "-t" || a.value === "-p" || a.value === "-Z",
    );
    if (!isListOnly) {
      let dir = ".";
      for (let i = 0; i < cmd.args.length; i++) {
        if (cmd.args[i]?.value === "-d") {
          dir = cmd.args[i + 1]?.value ?? ".";
          i++;
        }
      }
      const resolved = resolveRepoRelative(dir, cmd.cwd, ctx.repoRoot, caseInsensitive);
      if (cmd.cwdUnknown || resolved.relPath === ".") {
        verdicts.push(
          makeVerdict(
            "shell-opaque-write",
            ctx,
            "`unzip` extracts archive entries directly over the repository root.",
          ),
        );
      }
    }
    return;
  }

  if (cmd.name === "tar") {
    const isExtract = cmd.args.some((a, idx) => {
      const v = a.value;
      if (!v) return false;
      if (v === "--extract" || v === "--get") return true;
      if (v.startsWith("-") && !v.startsWith("--") && v.split(/[Cf]/, 1)[0]?.includes("x"))
        return true;
      if (idx === 0 && /^[a-zA-Z]+$/.test(v) && v.includes("x")) return true;
      return false;
    });
    if (isExtract) {
      let dir: string | null = cmd.cwd;
      for (let i = 0; i < cmd.args.length; i++) {
        const arg = cmd.args[i];
        const v = arg?.value;
        if (v === "--") break;
        const shortDirectory = /^-x?C/.exec(v ?? arg?.segments?.[0] ?? "")?.[0];
        const longDirectory = (v ?? arg?.segments?.[0])?.startsWith("--directory=");
        if (v === "--directory" || (v !== undefined && v !== null && shortDirectory === v)) {
          i++;
          dir = resolveTarDirectory(cmd.args[i]?.value ?? null, dir, ctx, caseInsensitive);
        } else if (shortDirectory || longDirectory) {
          const target = v?.slice(shortDirectory?.length ?? "--directory=".length) ?? null;
          dir = resolveTarDirectory(target, dir, ctx, caseInsensitive);
        } else if (v === "--file" || /^-[^-]*f$/.test(v ?? "")) {
          i++;
        }
      }
      const resolved = resolveRepoRelative(dir ?? cmd.cwd, cmd.cwd, ctx.repoRoot, caseInsensitive);
      if (cmd.cwdUnknown || resolved.relPath === ".") {
        verdicts.push(
          makeVerdict(
            "shell-opaque-write",
            ctx,
            "`tar -x` extracts archive entries directly over the repository root.",
          ),
        );
      }
    }
  }
}

function resolveTarDirectory(
  target: string | null,
  cwd: string | null,
  ctx: HookEvalContext,
  caseInsensitive: boolean,
): string | null {
  if (!target || (cwd === null && !isAbsolutePath(target))) return null;
  const base = cwd ?? ctx.cwd;
  const canonical = ctx.resolvePath?.(target, base) ?? target;
  return resolveRepoRelative(canonical, base, ctx.repoRoot, caseInsensitive).normalized;
}

/**
 * npm config lines that leave out devDependencies (`omit=dev`, `omit[]=dev`, `production=true`,
 * `only=prod`), which npm and pnpm read from `.npmrc` files (review I5).
 */
const NPMRC_DROPS_DEV =
  /(?:^|[\s'"])(?:omit(?:\[\])?\s*=\s*["']?dev\b|production\s*=\s*["']?(?!false\b|0\b)[^\s'"]|only\s*=\s*["']?prod)/im;

/** A write to an npm config file whose text (or writing command) turns devDependencies off. */
function npmrcWriteDropsDev(wt: AnalyzedWriteTarget): boolean {
  const base =
    normalizePath(wt.target ?? wt.raw)
      .split("/")
      .at(-1) ?? "";
  if (base !== ".npmrc" && base !== "npmrc") return false;
  return NPMRC_DROPS_DEV.test(`${wt.content ?? ""}\n${wt.sourceCommand}`);
}

export function evaluateWriteTargets(
  targets: readonly AnalyzedWriteTarget[],
  ctx: HookEvalContext,
  verdicts: RuleVerdict[],
): void {
  const caseInsensitive = isCaseInsensitivePlatform(ctx.platform);

  for (const wt of targets) {
    if (wt.kind === "inline-code") {
      const code = wt.target ?? wt.raw;
      const protectedMention = (path: string): string | null => {
        const hit = findProtectedLiteralMention(path, ctx.config);
        if (hit !== null || wt.cwdUnknown) return hit;
        const target = ctx.resolvePath?.(path, wt.cwd) ?? path;
        const { relPath } = resolveRepoRelative(target, wt.cwd, ctx.repoRoot, caseInsensitive);
        if (relPath === null) return null;
        return classifyProtectedPath(relPath, ctx.config, {
          caseInsensitive,
          touchesManagedBlock: true,
        }).pattern;
      };
      const isProtected = (path: string): boolean =>
        findProtectedLiteralMention(path, ctx.config) !== null;
      if (!inlineCodeWrites(code, isProtected)) continue;
      const paths = wt.interpreter
        ? literalInlineWriteTargets(code, wt.interpreter, isProtected)
        : null;
      const hit =
        paths === null
          ? findProtectedLiteralMention(code, ctx.config)
          : (paths.map(protectedMention).find((path) => path !== null) ?? null);
      if (hit !== null) {
        verdicts.push(
          makeVerdict(
            "shell-write-protected",
            ctx,
            `Inline script writes protected path '${hit}'. Use dedicated edit tools for gate files, or '--prune-suppressions' / 'size --update' / 'baseline move' for baselines.`,
          ),
        );
      }
      continue;
    }

    if (npmrcWriteDropsDev(wt)) {
      verdicts.push(
        makeVerdict(
          "disable-harness-prod-install",
          ctx,
          `Writing '${wt.raw}' makes npm and pnpm leave out devDependencies, which removes the installed '@opendesignai/harness' and disables hooks.`,
        ),
      );
      continue;
    }

    if (wt.target === null && wt.pattern !== undefined) {
      // Glob target: deny when some protected path matches the pattern.
      const rel = repoRelativeGlob(wt.pattern, wt.cwd, wt.cwdUnknown, ctx, caseInsensitive);
      const cls =
        rel === null
          ? null
          : classifyProtectedGlob(rel, ctx.config, {
              caseInsensitive,
              ...(wt.recursiveRemovalOrMove ? { recursiveRemovalOrMove: true } : {}),
            });
      if (cls !== null && cls.kind !== "none") {
        verdicts.push(
          makeVerdict(
            "shell-write-protected",
            ctx,
            `Shell write target '${wt.raw}' can expand to ${cls.kind}-class protected path '${cls.pattern ?? ""}' and is denied. Name the files explicitly.`,
          ),
        );
      }
      if (cls && (!wt.cwdUnknown || isAbsolutePath(wt.pattern) || cls.kind !== "none")) continue;
    }

    if (wt.target === null) {
      // Dynamic target: look only at the writing command and where its variables came from (review I5).
      const hint = wt.provenance ? `${wt.sourceCommand}\n${wt.provenance}` : wt.sourceCommand;
      const hit = findProtectedLiteralMention(hint, ctx.config);
      if (hit !== null) {
        verdicts.push(
          makeVerdict(
            "shell-write-protected",
            ctx,
            `Dynamic write target '${wt.raw}' appears alongside protected path '${hit}' and is denied.`,
          ),
        );
      }
      continue;
    }

    if (wt.cwdUnknown) {
      const hit = findProtectedLiteralMention(wt.target, ctx.config);
      if (hit !== null) {
        verdicts.push(
          makeVerdict(
            "shell-write-protected",
            ctx,
            `Write target '${wt.target}' under unknown working directory matches protected path '${hit}' and is denied.`,
          ),
        );
        continue;
      }
    }

    const resolved = resolveRepoRelative(wt.target, wt.cwd, ctx.repoRoot, caseInsensitive);
    if (resolved.outsideRepo) {
      const cwdResolved = resolveRepoRelative(".", wt.cwd, ctx.repoRoot, caseInsensitive);
      if (cwdResolved.outsideRepo && !wt.target.startsWith("/")) {
        const hit = findProtectedLiteralMention(wt.target, ctx.config);
        if (hit !== null) {
          verdicts.push(
            makeVerdict(
              "shell-write-protected",
              ctx,
              `Relative write target '${wt.target}' from outside-repo cwd matches protected path '${hit}' and is denied.`,
            ),
          );
        }
      }
      continue;
    }

    if (resolved.relPath !== null) {
      const cls = classifyProtectedPath(resolved.relPath, ctx.config, {
        caseInsensitive,
        touchesManagedBlock: true,
        ...(wt.recursiveRemovalOrMove ? { recursiveRemovalOrMove: true } : {}),
      });
      if (cls.kind === "D" || cls.kind === "G") {
        const guidance =
          cls.kind === "G"
            ? "Gate files cannot be written via shell; use an edit tool instead."
            : "Baselines may only shrink via `oxlint --prune-suppressions`, `od-harness size --update`, or `od-harness baseline move`; generated agent files and `.git` cannot be modified via shell.";
        verdicts.push(
          makeVerdict(
            "shell-write-protected",
            ctx,
            `Shell write to ${cls.kind}-class protected path '${resolved.relPath}' is denied. ${guidance}`,
          ),
        );
      }
    }
  }
}
