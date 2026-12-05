// Package manager rules (Plan 2.1.2 rows 9, 14, 19, 23): publishing, forwarded baseline flags,
// dependency changes and the ways a package manager can remove the installed harness.
import type { AnalyzedCommand, ResolvedArg } from "../shell/types.ts";
import type { HookEvalContext, RuleVerdict } from "../types.ts";
import { evaluateOpaqueKeywordFallback } from "./opaque.ts";
import { resolvePackageManagerCommand } from "./pm-commands.ts";
import { makeVerdict } from "./verdict.ts";

const HARNESS_PKG_NAME = "@opendesignai/harness";

function argsMentionHarnessPackage(args: readonly ResolvedArg[]): boolean {
  return args.some((a) => {
    const v = a.value ?? a.raw;
    return v === HARNESS_PKG_NAME || v.startsWith(`${HARNESS_PKG_NAME}@`);
  });
}

/** Options before the subcommand that take the next argument as their value. */
const GLOBAL_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  pnpm: new Set([
    "-C",
    "--dir",
    "--filter",
    "-F",
    "--filter-prod",
    "--config",
    "--store-dir",
    "--state-dir",
    "--reporter",
    "--loglevel",
    "--registry",
    "--env-file",
    "--npmrc-auth-file",
    "--workspace-packages",
    "--https-proxy",
    "--http-proxy",
    "--no-proxy",
  ]),
  npm: new Set([
    "--prefix",
    "-C",
    "-w",
    "--workspace",
    "--loglevel",
    "--registry",
    "--userconfig",
    "--globalconfig",
    "--cache",
    "--location",
    "--omit",
    "--include",
    "--tag",
    "--otp",
    "--access",
  ]),
  yarn: new Set(["--cwd", "--mode", "--config"]),
  bun: new Set(["--cwd", "-c", "--config"]),
};

interface PackageManagerSubcommand {
  /** The subcommand word as written. */
  readonly sub: string;
  /** The command the package manager runs for it (`npm pub` runs `publish`). */
  readonly command: string;
  readonly subIdx: number;
}

function findPackageManagerSubcommand(
  pm: string,
  args: readonly ResolvedArg[],
): PackageManagerSubcommand | "dynamic" | null {
  const valueFlags = GLOBAL_VALUE_FLAGS[pm] ?? new Set<string>();
  let found: PackageManagerSubcommand | null = null;
  for (let i = 0; i < args.length; i++) {
    const v = args[i]?.value;
    if (v === null || v === undefined) return found ?? "dynamic";
    if (!v) continue;
    if (v === "--") return found;
    if (valueFlags.has(v)) {
      i++;
      continue;
    }
    if (v.startsWith("-")) continue;
    const command = resolvePackageManagerCommand(pm, v) ?? v;
    // `pnpm recursive <command>` (also `pnpm m`, `pnpm multi`) runs <command> in every project.
    if (found === null && pm === "pnpm" && command === "recursive") {
      found = { sub: v, command, subIdx: i };
      continue;
    }
    return { sub: v, command, subIdx: i };
  }
  return found;
}

/** Install commands, by canonical name, that drop devDependencies under `--omit=dev` and the like. */
const INSTALL_COMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  npm: new Set(["install", "ci", "install-test", "install-ci-test"]),
  pnpm: new Set(["install", "add", "ci", "install-test"]),
};

/**
 * Installs that leave out devDependencies remove an installed `@opendesignai/harness` (row 23):
 * `npm ci --omit=dev`, `npm install --production`, `pnpm install --prod`/`-P`, `npm prune`,
 * `pnpm prune --prod`, and the same through `NODE_ENV=production` / `npm_config_*`.
 */
function omitsDevDependencies(cmd: AnalyzedCommand, command: string): boolean {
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
  const installs = INSTALL_COMMANDS[cmd.name];
  if (cmd.name === "npm") {
    if (command === "prune") return true;
    return (installs?.has(command) ?? false) && (omitDev || envProduction);
  }
  if (cmd.name === "pnpm") {
    const prod = omitDev || values.includes("-P");
    if (command === "prune") return prod;
    return (installs?.has(command) ?? false) && (prod || envProduction);
  }
  if (cmd.name === "yarn" || cmd.name === "bun") {
    return (
      (command === "install" || command === "i") &&
      (omitDev || values.includes("-p") || envProduction)
    );
  }
  return false;
}

/** Subcommands (canonical, or as written for yarn and bun) that remove a dependency. */
const REMOVE_COMMANDS: ReadonlySet<string> = new Set([
  "uninstall",
  "remove",
  "rm",
  "r",
  "un",
  "unlink",
]);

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
  const { sub, command, subIdx } = found;
  const named = command === sub ? `'${cmd.name} ${sub}'` : `'${cmd.name} ${sub}' (${command})`;

  // Row 9: publish / dist-tag / unpublish / deprecate
  if (
    command === "publish" ||
    command === "dist-tag" ||
    command === "unpublish" ||
    command === "deprecate" ||
    (cmd.name === "yarn" && command === "npm" && args.some((a) => a.value === "publish"))
  ) {
    verdicts.push(
      makeVerdict("publish-or-tag", ctx, `Package registry mutation (${named}) is denied.`),
    );
    return;
  }

  // Row 14: forwarded `--suppress*` or `size --init` via `npm run` / `pnpm run` / `yarn run`
  if (command === "run" || command === "run-script") {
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
  if (omitsDevDependencies(cmd, command)) {
    verdicts.push(
      makeVerdict(
        "disable-harness-prod-install",
        ctx,
        `${named} without devDependencies removes the installed '${HARNESS_PKG_NAME}' and disables hooks. Use \`npm ci\` or \`pnpm install --frozen-lockfile\` instead.`,
      ),
    );
    return;
  }

  // Explicit allowlist (Plan 2.1.1): `npm ci`, `pnpm install --frozen-lockfile`
  if (cmd.name === "npm" && command === "ci") return;
  if (
    cmd.name === "pnpm" &&
    command === "install" &&
    args.some((a) => a.value === "--frozen-lockfile")
  ) {
    return;
  }

  // Row 23 (takes precedence over Row 19): uninstalling @opendesignai/harness
  if (REMOVE_COMMANDS.has(command) && argsMentionHarnessPackage(args)) {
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
    if (command === "uninstall" || command === "update") {
      verdicts.push(
        makeVerdict(
          "pkg-modify-deps",
          ctx,
          `Modifying dependencies with ${named} changes package.json and lockfiles.`,
        ),
      );
      return;
    }
    if (command === "pkg" && (afterSub[0]?.value === "set" || afterSub[0]?.value === "delete")) {
      verdicts.push(
        makeVerdict(
          "pkg-modify-deps",
          ctx,
          `Modifying package.json via 'npm pkg ${afterSub[0]?.value ?? ""}' is gated.`,
        ),
      );
      return;
    }
    if (command === "install" || command === "install-test") {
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
    if (command === "add" || command === "remove" || command === "update") {
      verdicts.push(
        makeVerdict(
          "pkg-modify-deps",
          ctx,
          `Modifying dependencies with ${named} changes package.json and lockfiles.`,
        ),
      );
      return;
    }
    if ((command === "install" || command === "install-test") && positionalAfterSub.length > 0) {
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
    if (
      command === "add" ||
      command === "remove" ||
      command === "rm" ||
      command === "upgrade" ||
      command === "up"
    ) {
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
