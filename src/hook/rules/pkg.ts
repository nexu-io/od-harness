// Package manager rules (Plan 2.1.2 rows 9, 14, 19, 23): publishing, forwarded baseline flags,
// dependency changes and the ways a package manager can remove the installed harness.
import { readPackageOption } from "../shell/package-options.ts";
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
  let found: PackageManagerSubcommand | null = null;
  for (let i = 0; i < args.length;) {
    const subIdx = i;
    const v = args[i++]?.value;
    if (v === null || v === undefined) return found ?? "dynamic";
    if (!v) continue;
    if (v === "--") return found;
    const option = readPackageOption(pm, args, subIdx);
    if (option) {
      i = option.nextIndex;
      continue;
    }
    const command = resolvePackageManagerCommand(pm, v) ?? v;
    // `pnpm recursive <command>` (also `pnpm m`, `pnpm multi`) runs <command> in every project.
    if (found === null && pm === "pnpm" && command === "recursive") {
      found = { sub: v, command, subIdx };
      continue;
    }
    return { sub: v, command, subIdx };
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
  if (cmd.name === "npm" && command === "prune") return true;
  const installs = INSTALL_COMMANDS[cmd.name];
  const install =
    installs?.has(command) ??
    (["yarn", "bun"].includes(cmd.name) && ["i", "install"].includes(command));
  if (!install && !(cmd.name === "pnpm" && command === "prune")) return false;

  const config = new Map<string, string | null>();
  for (const { name, value } of [...(cmd.environment ?? []), ...cmd.assignments]) {
    if (name === "NODE_ENV") config.set(name, value);
    const key = /^(npm|pnpm)_config_(omit|only|production|include)$/i.exec(name);
    if (key?.[2] && (key[1]?.toLowerCase() === "npm" || cmd.name === "pnpm")) {
      config.set(key[2].toLowerCase(), value);
    }
  }
  const lists = new Map<string, (string | null)[]>();
  for (let index = 0; index < cmd.args.length;) {
    if (cmd.args[index]?.value === "--") break;
    const option = readPackageOption(cmd.name, cmd.args, index);
    if (!option) {
      index++;
      continue;
    }
    const { flag, operand } = option;
    index = option.nextIndex;
    if (flag === "--omit" || flag === "--include") {
      const list = lists.get(flag) ?? [];
      list.push(operand);
      lists.set(flag, list);
    } else if (flag === "--only") {
      config.set("only", operand);
    } else if (
      ["--prod", "--production"].includes(flag) ||
      (cmd.name === "pnpm" && flag === "-P") ||
      (["yarn", "bun"].includes(cmd.name) && flag === "-p")
    ) {
      config.set("production", operand ?? "true");
    } else if (flag === "--no-production" || flag === "--no-prod") {
      config.set("production", operand === "false" ? "true" : "false");
    }
  }
  function includesDev(key: string, fallback: boolean, unknown: boolean): boolean {
    const values = lists.get(`--${key}`) ?? (config.has(key) ? [config.get(key)] : undefined);
    return (
      values?.some((value) => (value == null ? unknown : value.split(/[\s,]+/).includes("dev"))) ??
      fallback
    );
  }
  const only = config.get("only");
  const prodOnly = only === null || only === "prod" || only === "production";
  const production = config.get("production");
  if (
    cmd.name === "npm" &&
    (includesDev("include", false, false) || (production === "false" && !prodOnly))
  )
    return false;
  return (
    prodOnly ||
    (production !== undefined && production !== "" && production !== "false") ||
    includesDev("omit", config.get("NODE_ENV") === "production", true)
  );
}

function hasNpmGlobalShorthand(args: readonly ResolvedArg[]): boolean {
  let global = false;
  for (let i = 0; i < args.length;) {
    const value = args[i]?.value;
    if (value === "--") break;
    if (value === null) return false;
    const option = readPackageOption("npm", args, i);
    i = option?.nextIndex ?? i + 1;
    if (option?.flag === "-g") {
      global = value === "-g" && option.enabled;
    } else if (option?.flag === "-L" || overridesNpmGlobal(option?.flag)) {
      global = false;
    }
  }
  return global;
}

function overridesNpmGlobal(flag: string | undefined): boolean {
  if (!flag?.startsWith("--")) return false;
  const name = flag.slice(2).replace(/^(?:no-)+/, "");
  return name !== "" && ["global", "local", "location"].some((key) => key.startsWith(name));
}

function positionalsAfter(manager: string, args: readonly ResolvedArg[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length;) {
    const arg = args[i];
    if (arg?.value === "--") {
      out.push(...args.slice(i + 1).map((a) => a.value ?? a.raw));
      break;
    }
    const option = readPackageOption(manager, args, i);
    i = option?.nextIndex ?? i + 1;
    if (arg && !option) out.push(arg.value ?? arg.raw);
  }
  return out;
}

/**
 * `npm pkg set|delete` keys that remove or replace the harness dependency: a key naming the package
 * (`devDependencies.@opendesignai/harness`, `overrides.@opendesignai/harness`) or a whole
 * dependency map (`npm pkg delete devDependencies`).
 */
function pkgKeyDropsHarness(key: string): boolean {
  return key.includes(HARNESS_PKG_NAME) || /^(?:dev|optional)?[dD]ependencies$/.test(key);
}

/**
 * A spec that installs something else under the harness name (`@opendesignai/harness@npm:left-pad`,
 * `@...@file:/tmp/empty`, `@...@link:`, `@...@github:`, `@...@user/repo`, `@...@workspace:*`):
 * a version, range or tag has neither `:` nor `/`.
 */
function replacesHarnessPackage(args: readonly ResolvedArg[]): boolean {
  return args.some((a) => {
    const v = a.value ?? a.raw;
    return (
      v.startsWith(`${HARNESS_PKG_NAME}@`) && /[:/]/.test(v.slice(HARNESS_PKG_NAME.length + 1))
    );
  });
}

/** Subcommands that add or change dependencies, by canonical name (yarn and bun as written). */
const INSTALL_LIKE: ReadonlySet<string> = new Set([
  "install",
  "install-test",
  "add",
  "update",
  "upgrade",
  "up",
  "i",
  "a",
]);

/** `config set` pairs (`omit dev`, `omit=dev`, `production true`) that leave out devDependencies. */
function configDropsDevDependencies(words: readonly string[]): boolean {
  for (let i = 0; i < words.length; i++) {
    const w = words[i] ?? "";
    const eq = w.indexOf("=");
    const key = (eq === -1 ? w : w.slice(0, eq)).toLowerCase();
    const value = (eq === -1 ? (words[++i] ?? "") : w.slice(eq + 1)).toLowerCase();
    if (key === "omit" && value.split(/[\s,]+/).includes("dev")) return true;
    if (key === "production" && !["false", "0", ""].includes(value)) return true;
    if (key === "only" && value.startsWith("prod")) return true;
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

  if (cmd.name === "pnpm" && command === "clean" && !cmd.packageScriptFound) {
    verdicts.push(
      makeVerdict(
        "disable-harness-rm-node-modules",
        ctx,
        `${named} removes node_modules, including the installed harness.`,
      ),
    );
    return;
  }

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

  // Row 23: other ways to drop the harness (review round 4, I5)
  const afterSub = args.slice(subIdx + 1);
  const words = positionalsAfter(cmd.name, afterSub);
  if (command === "pkg" && (words[0] === "set" || words[0] === "delete")) {
    if (words.slice(1).some((w) => pkgKeyDropsHarness(w.split("=")[0] ?? ""))) {
      verdicts.push(
        makeVerdict(
          "disable-harness-uninstall",
          ctx,
          `${named} ${words[0]} removes or replaces the '${HARNESS_PKG_NAME}' dependency, which disables hooks.`,
        ),
      );
      return;
    }
  }
  if (INSTALL_LIKE.has(command) && replacesHarnessPackage(afterSub)) {
    verdicts.push(
      makeVerdict(
        "disable-harness-uninstall",
        ctx,
        `${named} installs another package under the name '${HARNESS_PKG_NAME}', which disables hooks.`,
      ),
    );
    return;
  }
  const configSet =
    command === "set" ? words : command === "config" && words[0] === "set" ? words.slice(1) : null;
  if (configSet !== null && configDropsDevDependencies(configSet)) {
    verdicts.push(
      makeVerdict(
        "disable-harness-prod-install",
        ctx,
        `${named} makes later installs leave out devDependencies, which removes the installed '${HARNESS_PKG_NAME}' and disables hooks.`,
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
      if (command === "install" && hasNpmGlobalShorthand(args)) return;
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
      if (words.length > 0 || hasSaveFlag) {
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
    if ((command === "install" || command === "install-test") && words.length > 0) {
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
