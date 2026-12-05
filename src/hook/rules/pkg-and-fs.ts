// Package manager, baseline/harness, destructive `rm`, bulk writes, and write-target rules (Plan 2.1.2 rows 9, 14, 15, 16, 19, 20, 23).
import {
  classifyProtectedPath,
  findProtectedLiteralMention,
  isCaseInsensitivePlatform,
  resolveRepoRelative,
} from "../paths.ts";
import { inlineCodeWrites } from "../shell/inline-code.ts";
import type { AnalyzedCommand, AnalyzedWriteTarget, ResolvedArg } from "../shell/types.ts";
import type { HookEvalContext, RuleVerdict } from "../types.ts";
import { evaluateOpaqueKeywordFallback } from "./opaque.ts";
import { makeVerdict } from "./verdict.ts";

const HARNESS_PKG_NAME = "@opendesignai/harness";

function argsMentionHarnessPackage(args: readonly ResolvedArg[]): boolean {
  return args.some((a) => {
    const v = a.value ?? a.raw;
    return v === HARNESS_PKG_NAME || v.startsWith(`${HARNESS_PKG_NAME}@`);
  });
}

function findPackageManagerSubcommand(
  pm: string,
  args: readonly ResolvedArg[],
): { sub: string; subIdx: number } | "dynamic" | null {
  const valueFlags =
    pm === "pnpm"
      ? new Set([
          "-C",
          "--dir",
          "--filter",
          "-F",
          "--config",
          "--store-dir",
          "--reporter",
          "--loglevel",
        ])
      : pm === "npm"
        ? new Set([
            "--prefix",
            "-C",
            "-w",
            "--workspace",
            "--loglevel",
            "--registry",
            "--userconfig",
            "--cache",
          ])
        : pm === "yarn"
          ? new Set(["--cwd", "--mode", "--config"])
          : new Set(["--cwd", "-c", "--config"]);

  for (let i = 0; i < args.length; i++) {
    const v = args[i]?.value;
    if (v === null || v === undefined) return "dynamic";
    if (!v) continue;
    if (v === "--") return null;
    if (valueFlags.has(v)) {
      i++;
      continue;
    }
    if (v.startsWith("-")) continue;
    return { sub: v, subIdx: i };
  }
  return null;
}

/**
 * Installs that leave out devDependencies remove an installed `@opendesignai/harness` (row 23):
 * `npm ci --omit=dev`, `npm install --production`, `pnpm install --prod`/`-P`, `npm prune`,
 * `pnpm prune --prod`, and the same through `NODE_ENV=production` / `npm_config_*`.
 */
function omitsDevDependencies(cmd: AnalyzedCommand, sub: string): boolean {
  const values = cmd.args.map((a) => a.value);
  const omitDev = values.some(
    (v, i) =>
      v === "--omit=dev" ||
      (v === "--omit" && values[i + 1] === "dev") ||
      v === "--only=prod" ||
      v === "--only=production" ||
      (v !== null && /^--prod(?:uction)?(?:=(?!false$).*)?$/.test(v)),
  );
  const envProduction = cmd.assignments.some(
    (a) =>
      (a.name === "NODE_ENV" && a.value === "production") ||
      /^npm_config_(?:omit|production|only)$/i.test(a.name),
  );
  const installs = new Set(["install", "i", "ci", "clean-install", "ic", "install-clean", "add"]);
  if (cmd.name === "npm") {
    if (sub === "prune") return true;
    return installs.has(sub) && (omitDev || envProduction);
  }
  if (cmd.name === "pnpm") {
    const prod = omitDev || values.includes("-P");
    if (sub === "prune") return prod;
    return installs.has(sub) && (prod || envProduction);
  }
  if (cmd.name === "yarn" || cmd.name === "bun") {
    return (
      (sub === "install" || sub === "i") && (omitDev || values.includes("-p") || envProduction)
    );
  }
  return false;
}

export function evaluatePackageManagerCommand(
  cmd: AnalyzedCommand,
  ctx: HookEvalContext,
  verdicts: RuleVerdict[],
): void {
  const args = cmd.args;
  const found = findPackageManagerSubcommand(cmd.name, args);
  if (found === "dynamic") {
    evaluateOpaqueKeywordFallback(cmd.rawCommand, `dynamic ${cmd.name} subcommand`, ctx, verdicts);
    return;
  }
  if (!found) {
    // A bare `yarn` / `bun` (no subcommand) installs.
    const installs = cmd.name === "yarn" || cmd.name === "bun";
    if (installs && omitsDevDependencies(cmd, "install")) {
      verdicts.push(
        makeVerdict(
          "disable-harness-prod-install",
          ctx,
          `'${cmd.name}' without devDependencies removes the installed '${HARNESS_PKG_NAME}' and disables hooks.`,
        ),
      );
    }
    return;
  }
  const { sub, subIdx } = found;

  // Row 9: publish / dist-tag / unpublish / deprecate
  if (
    sub === "publish" ||
    sub === "dist-tag" ||
    sub === "unpublish" ||
    sub === "deprecate" ||
    (cmd.name === "yarn" && sub === "npm" && args.some((a) => a.value === "publish"))
  ) {
    verdicts.push(
      makeVerdict(
        "publish-or-tag",
        ctx,
        `Package registry mutation ('${cmd.name} ${sub}') is denied.`,
      ),
    );
    return;
  }

  // Row 14: forwarded `--suppress*` or `size --init` via `npm run` / `pnpm run` / `yarn run`
  if (sub === "run" || sub === "run-script") {
    const hasSuppress = args.some((a) => a.value !== null && a.value.startsWith("--suppress"));
    if (hasSuppress) {
      verdicts.push(
        makeVerdict(
          "write-baseline",
          ctx,
          "Passing '--suppress*' through a package script writes lint baselines and is denied.",
        ),
      );
    }
    const hasSizeInit =
      args.some((a) => a.value === "size") && args.some((a) => a.value === "--init");
    if (hasSizeInit) {
      verdicts.push(
        makeVerdict(
          "write-baseline",
          ctx,
          "Running `od-harness size --init` through a package script is denied.",
        ),
      );
    }
    return;
  }

  // Row 23: installs without devDependencies drop the harness (before the explicit allowlist)
  if (omitsDevDependencies(cmd, sub)) {
    verdicts.push(
      makeVerdict(
        "disable-harness-prod-install",
        ctx,
        `'${cmd.name} ${sub}' without devDependencies removes the installed '${HARNESS_PKG_NAME}' and disables hooks. Use \`npm ci\` or \`pnpm install --frozen-lockfile\` instead.`,
      ),
    );
    return;
  }

  // Explicit allowlist (Plan 2.1.1): `npm ci`, `pnpm install --frozen-lockfile`
  if (cmd.name === "npm" && sub === "ci") return;
  if (
    cmd.name === "pnpm" &&
    (sub === "install" || sub === "i") &&
    args.some((a) => a.value === "--frozen-lockfile")
  ) {
    return;
  }

  // Row 23 (takes precedence over Row 19): uninstalling @opendesignai/harness
  const isRemove =
    sub === "uninstall" ||
    sub === "remove" ||
    sub === "rm" ||
    sub === "r" ||
    sub === "un" ||
    sub === "unlink";
  if (isRemove && argsMentionHarnessPackage(args)) {
    verdicts.push(
      makeVerdict(
        "disable-harness-uninstall",
        ctx,
        `Uninstalling '${HARNESS_PKG_NAME}' disables repository hooks and is denied.`,
      ),
    );
    return;
  }

  // Row 19: dependency mutation commands
  const afterSub = args.slice(subIdx + 1);
  const positionalAfterSub = afterSub.filter((a) => a.value && !a.value.startsWith("-"));

  if (cmd.name === "npm") {
    if (
      sub === "uninstall" ||
      sub === "remove" ||
      sub === "rm" ||
      sub === "r" ||
      sub === "un" ||
      sub === "update" ||
      sub === "up"
    ) {
      verdicts.push(
        makeVerdict(
          "pkg-modify-deps",
          ctx,
          `Modifying dependencies with 'npm ${sub}' changes package.json and lockfiles.`,
        ),
      );
      return;
    }
    if (sub === "pkg" && (afterSub[0]?.value === "set" || afterSub[0]?.value === "delete")) {
      verdicts.push(
        makeVerdict(
          "pkg-modify-deps",
          ctx,
          `Modifying package.json via 'npm pkg ${afterSub[0]?.value ?? ""}' is gated.`,
        ),
      );
      return;
    }
    if (sub === "install" || sub === "i" || sub === "add") {
      const hasSaveFlag = afterSub.some(
        (a) =>
          a.value === "-D" ||
          a.value === "-S" ||
          a.value === "-E" ||
          a.value === "--save" ||
          a.value === "--save-dev" ||
          a.value === "--save-optional" ||
          a.value === "--save-exact",
      );
      if (positionalAfterSub.length > 0 || hasSaveFlag) {
        verdicts.push(
          makeVerdict(
            "pkg-modify-deps",
            ctx,
            "Installing packages with `npm install` modifies dependencies and lockfiles.",
          ),
        );
      }
      return;
    }
  }

  if (cmd.name === "pnpm") {
    if (
      sub === "add" ||
      sub === "remove" ||
      sub === "rm" ||
      sub === "uninstall" ||
      sub === "update" ||
      sub === "up"
    ) {
      verdicts.push(
        makeVerdict(
          "pkg-modify-deps",
          ctx,
          `Modifying dependencies with 'pnpm ${sub}' changes package.json and lockfiles.`,
        ),
      );
      return;
    }
    if ((sub === "install" || sub === "i") && positionalAfterSub.length > 0) {
      verdicts.push(
        makeVerdict(
          "pkg-modify-deps",
          ctx,
          "Installing additional packages with `pnpm install <pkg>` modifies dependencies.",
        ),
      );
    }
    return;
  }

  if (cmd.name === "yarn" || cmd.name === "bun") {
    if (sub === "add" || sub === "remove" || sub === "rm" || sub === "upgrade" || sub === "up") {
      verdicts.push(
        makeVerdict(
          "pkg-modify-deps",
          ctx,
          `Modifying dependencies with '${cmd.name} ${sub}' changes package.json and lockfiles.`,
        ),
      );
    }
  }
}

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
      if (v.startsWith("-") && !v.startsWith("--") && v.includes("x")) return true;
      if (idx === 0 && /^[a-zA-Z]+$/.test(v) && v.includes("x")) return true;
      return false;
    });
    if (isExtract) {
      let dir = ".";
      for (let i = 0; i < cmd.args.length; i++) {
        const v = cmd.args[i]?.value;
        if (v === "-C" || v === "--directory") {
          dir = cmd.args[i + 1]?.value ?? ".";
          i++;
        } else if (v?.startsWith("--directory=")) {
          dir = v.slice("--directory=".length);
        }
      }
      const resolved = resolveRepoRelative(dir, cmd.cwd, ctx.repoRoot, caseInsensitive);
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

export function evaluateWriteTargets(
  targets: readonly AnalyzedWriteTarget[],
  ctx: HookEvalContext,
  verdicts: RuleVerdict[],
): void {
  const caseInsensitive = isCaseInsensitivePlatform(ctx.platform);

  for (const wt of targets) {
    if (wt.kind === "inline-code") {
      // Inline code counts as a write only when it calls a file-writing API (review I5).
      const code = wt.target ?? wt.raw;
      if (!inlineCodeWrites(code)) continue;
      const hit = findProtectedLiteralMention(code, ctx.config);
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
