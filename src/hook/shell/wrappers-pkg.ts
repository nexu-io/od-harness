// Package-runner wrappers: npx, bunx, uvx, uv run, corepack, pnpm, npm and yarn (Plan 2.1.6).
import { resolvePackageManagerCommand } from "../rules/pm-commands.ts";
import { isLongOption } from "./options.ts";
import { readPackageOption } from "./package-options.ts";
import type { ResolvedArg, WrapperCollector, WrapperDirectory, WrapperStep } from "./types.ts";
import { skipOptions } from "./wrapper-options.ts";

/**
 * pnpm commands that are not binaries. Any other first argument makes pnpm run a package script of
 * that name or, failing that, the binary (`pnpm oxlint --suppress-all` runs oxlint).
 */
const PNPM_BUILTINS: ReadonlySet<string> = new Set([
  // Commands pnpm passes through to npm.
  "access",
  "adduser",
  "bugs",
  "deprecate",
  "dist-tag",
  "dist-tags",
  "docs",
  "edit",
  "find",
  "home",
  "info",
  "issues",
  "login",
  "logout",
  "owner",
  "ping",
  "pkg",
  "prefix",
  "profile",
  "repo",
  "search",
  "set-script",
  "ss",
  "show",
  "star",
  "stars",
  "team",
  "token",
  "unpublish",
  "undeprecate",
  "unstar",
  "view",
  "v",
  "whoami",
  // pnpm's own commands and aliases.
  "add",
  "approve",
  "approve-builds",
  "audit",
  "bin",
  "c",
  "cache",
  "catalog",
  "cat-file",
  "cat-index",
  "change",
  "ci",
  "clean-install",
  "completion",
  "config",
  "create",
  "dedupe",
  "deploy",
  "dislink",
  "doctor",
  "env",
  "fetch",
  "find-hash",
  "fund",
  "get",
  "help",
  "ic",
  "ignored-builds",
  "i",
  "ignored-builtins",
  "import",
  "init",
  "install",
  "install-clean",
  "install-test",
  "it",
  "la",
  "lane",
  "licences",
  "licenses",
  "link",
  "list",
  "ll",
  "ln",
  "ls",
  "m",
  "multi",
  "outdated",
  "pack",
  "pack-app",
  "patch",
  "patch-commit",
  "patch-remove",
  "peers",
  "permissions",
  "pipeline",
  "prune",
  "publish",
  "rb",
  "rebuild",
  "recursive",
  "remove",
  "restart",
  "rm",
  "root",
  "rt",
  "run",
  "run-script",
  "runtime",
  "s",
  "sbom",
  "se",
  "self-update",
  "server",
  "set",
  "setup",
  "shim",
  "stage",
  "start",
  "stop",
  "store",
  "t",
  "test",
  "tst",
  "r",
  "un",
  "uni",
  "uninstall",
  "unlink",
  "up",
  "update",
  "upgrade",
  "version",
  "why",
  "with",
]);

/** yarn commands that are not binaries; anything else runs a script or binary of that name. */
const YARN_BUILTINS: ReadonlySet<string> = new Set([
  "add",
  "audit",
  "autoclean",
  "bin",
  "cache",
  "check",
  "config",
  "constraints",
  "create",
  "dedupe",
  "deprecate",
  "dist-tag",
  "explain",
  "generate-lock-entry",
  "global",
  "help",
  "import",
  "info",
  "init",
  "install",
  "licenses",
  "link",
  "list",
  "login",
  "logout",
  "npm",
  "outdated",
  "owner",
  "pack",
  "patch",
  "patch-commit",
  "plugin",
  "policies",
  "publish",
  "rebuild",
  "r",
  "remove",
  "rm",
  "run",
  "search",
  "set",
  "stage",
  "tag",
  "team",
  "test",
  "un",
  "uninstall",
  "unlink",
  "unplug",
  "unpublish",
  "up",
  "upgrade",
  "upgrade-interactive",
  "version",
  "versions",
  "why",
  "workspace",
  "workspaces",
]);

export function isImplicitPackageCommand(manager: string, command: string): boolean {
  return (
    (manager === "pnpm" && !PNPM_BUILTINS.has(command)) ||
    (manager === "yarn" && !YARN_BUILTINS.has(command))
  );
}

function trackDirectory(
  manager: string,
  directory: WrapperDirectory,
  option: NonNullable<ReturnType<typeof readPackageOption>>,
) {
  if (manager === "npm") {
    // npm exec and npx use --prefix/-C for package lookup and run in the caller's cwd.
    // Workspace selection can move execution. npm run resolves its own script directory.
    if (option.filter || option.flag === "--workspaces" || option.flag === "-ws") {
      directory.cwdUnknown = true;
    }
    return;
  }
  if (option.directory) {
    if (option.operand) directory.cwdOverride = option.operand;
    else directory.cwdUnknown = true;
  }
  if (
    option.filter ||
    ["-r", "--recursive", "-w", "--workspace-root", "--workspaces", "-ws"].includes(option.flag)
  ) {
    directory.cwdUnknown = true;
  }
}

function leadingPackageOptions(manager: string, rest: readonly ResolvedArg[], start = 0) {
  let nextIndex = start;
  const directory: WrapperDirectory = {};
  for (
    let option = readPackageOption(manager, rest, nextIndex);
    option;
    option = readPackageOption(manager, rest, nextIndex)
  ) {
    trackDirectory(manager, directory, option);
    nextIndex = option.nextIndex;
  }
  return { nextIndex, directory };
}

function staticScript(args: readonly ResolvedArg[]): { script: string | null; raw: string } {
  const allStatic = args.every((a) => a.isStatic && a.value !== null);
  return {
    script: allStatic ? args.map((a) => a.value ?? "").join(" ") : null,
    raw: args.map((a) => a.raw).join(" "),
  };
}

/** `bunx` and `uvx`: options, `-c`/`--call <script>`, then the binary. */
export function consumeNpxLike(rest: readonly ResolvedArg[], sink: WrapperCollector): WrapperStep {
  const valueFlags = new Set(["-p", "--package", "--from", "--with", "--python"]);
  return skipOptions(rest, valueFlags, {
    isScriptFlag: (v) => v === "-c" || isLongOption(v, "--call"),
    sink,
  });
}

/** `uv run [options] <command>`; other `uv` subcommands are not wrappers. */
export function consumeUv(rest: readonly ResolvedArg[]): WrapperStep | null {
  if (rest[0]?.value !== "run") return null;
  const valueFlags = new Set([
    "--with",
    "--with-requirements",
    "--with-editable",
    "--python",
    "-p",
    "--package",
    "--directory",
    "--project",
    "--env-file",
    "--extra",
    "--group",
    "--index",
    "--index-url",
    "--extra-index-url",
  ]);
  let i = 1;
  while (i < rest.length) {
    const v = rest[i]?.value;
    if (v === "--") {
      i++;
      break;
    }
    if (v && valueFlags.has(v)) {
      i += 2;
      continue;
    }
    if (v?.startsWith("-")) {
      i++;
      continue;
    }
    break;
  }
  return { nextIndex: i };
}

/** `pnpm exec`/`dlx` options, honoring the shell mode `-c`/`--shell-mode`. */
function consumePnpmExec(
  rest: readonly ResolvedArg[],
  start: number,
  sink: WrapperCollector,
  directory: WrapperDirectory,
): number {
  let next = start;
  while (next < rest.length) {
    const v = rest[next]?.value;
    if (v === "--") return next + 1;
    if (v === "-c" || isLongOption(v, "--shell-mode")) {
      const scriptArgs = rest.slice(next + 1);
      sink.nestedScripts.push(
        staticScript(scriptArgs[0]?.value === "--" ? scriptArgs.slice(1) : scriptArgs),
      );
      return rest.length;
    }
    if (v === "--package") {
      next += 2;
      continue;
    }
    const option = readPackageOption("pnpm", rest, next);
    if (!option) return next;
    trackDirectory("pnpm", directory, option);
    next = option.nextIndex;
  }
  return next;
}

export function consumePnpm(
  rest: readonly ResolvedArg[],
  sink: WrapperCollector,
): WrapperStep | null {
  const { nextIndex, directory } = leadingPackageOptions("pnpm", rest);
  let k = nextIndex;
  let sub = rest[k]?.value;
  if (sub === null || sub === undefined) return null;
  // `pnpm recursive exec ...` (also `pnpm m`, `pnpm multi`) runs the next command in every project.
  if (resolvePackageManagerCommand("pnpm", sub) === "recursive") {
    directory.cwdUnknown = true;
    k = leadingPackageOptions("pnpm", rest, k + 1).nextIndex;
    sub = rest[k]?.value;
    if (sub === null || sub === undefined) return null;
  }
  const command = resolvePackageManagerCommand("pnpm", sub);
  if (command === "clean" && requestsPackageHelp("pnpm", rest)) {
    return { nextIndex: rest.length, queryOnly: true };
  }
  if (command === "exec" || command === "dlx") {
    const next = consumePnpmExec(rest, k + 1, sink, directory);
    return { nextIndex: next, ...directory };
  }
  if (isImplicitPackageCommand("pnpm", sub)) {
    // Implicit exec: `pnpm <bin> ...` runs the binary (or a package script of the same name).
    // pnpm stays the analyzed command too, so a builtin missing from the list keeps its rules.
    const args = rest.slice(k);
    sink.extraCommands.push({ ...directory, args, raw: args.map((a) => a.raw).join(" ") });
  }
  return null;
}

const NPM_HELP = new Set(["--help", "--usage", "-h", "-H", "-?"]);

const PNPM_HELP = new Set(["--help", "-h"]);

function requestsPackageHelp(manager: "npm" | "pnpm", args: readonly ResolvedArg[]): boolean {
  const flags = manager === "npm" ? NPM_HELP : PNPM_HELP;
  if (!args.some((arg) => flags.has(arg.value ?? ""))) return false;
  let help = false;
  for (let index = 0; index < args.length;) {
    const value = args[index]?.value;
    if (value == null) return false;
    if (value === "--") break;
    const option = readPackageOption(manager, args, index);
    if (!option) {
      index++;
      continue;
    }
    index = option.nextIndex;
    if (flags.has(option.flag)) help = flags.has(value) && option.enabled;
    else if (!option.known) help = false;
    if (!help && option.mightTakeValue && flags.has(args[index]?.value ?? "")) index++;
  }
  return help;
}

export function consumeNpm(
  rest: readonly ResolvedArg[],
  sink: WrapperCollector,
): WrapperStep | null {
  const { nextIndex: k, directory } = leadingPackageOptions("npm", rest);
  const sub = rest[k]?.value;
  if (requestsPackageHelp("npm", rest)) {
    return { nextIndex: rest.length, queryOnly: true };
  }
  // npm resolves abbreviations and aliases (`npm exe`, `npm x`) before running the command.
  if (!sub || resolvePackageManagerCommand("npm", sub) !== "exec") return null;
  return consumeNpmExec(rest, sink, k + 1, directory);
}

/** npx shares npm exec's prefix and workspace selection. */
export function consumeNpmExec(
  rest: readonly ResolvedArg[],
  sink: WrapperCollector,
  start = 0,
  directory: WrapperDirectory = {},
): WrapperStep {
  let next = start;
  while (next < rest.length) {
    const v = rest[next]?.value;
    if (v === "--") {
      next++;
      break;
    }
    if (v === "-c" || isLongOption(v, "--call")) {
      const s = rest[next + 1];
      sink.nestedScripts.push({ script: s?.isStatic ? s.value : null, raw: s?.raw ?? "" });
      return { nextIndex: rest.length, ...directory };
    }
    if (v === "-p" || v === "--package") {
      next += 2;
      continue;
    }
    const option = readPackageOption("npm", rest, next);
    if (!option) break;
    trackDirectory("npm", directory, option);
    next = option.nextIndex;
  }
  return { nextIndex: next, ...directory };
}

export function consumeYarn(
  rest: readonly ResolvedArg[],
  sink: WrapperCollector,
): WrapperStep | null {
  const { nextIndex: k, directory } = leadingPackageOptions("yarn", rest);
  const sub = rest[k]?.value;
  if (sub === null || sub === undefined) return null;
  if (sub === "dlx" || sub === "exec") {
    let next = k + 1;
    while (next < rest.length && rest[next]?.value?.startsWith("-")) {
      if (rest[next]?.value === "--") {
        next++;
        break;
      }
      if (rest[next]?.value === "-p" || rest[next]?.value === "--package") {
        next += 2;
        continue;
      }
      next++;
    }
    return { nextIndex: next, ...directory };
  }
  if (isImplicitPackageCommand("yarn", sub)) {
    // Implicit run: `yarn <bin> ...` runs a package script or binary of that name.
    const args = rest.slice(k);
    sink.extraCommands.push({ ...directory, args, raw: args.map((a) => a.raw).join(" ") });
  }
  return null;
}

export function consumeCorepack(rest: readonly ResolvedArg[]): WrapperStep | null {
  const sub = rest[0]?.value;
  if (sub === "pnpm" || sub === "yarn" || sub === "npm") return { nextIndex: 0 };
  return null;
}
