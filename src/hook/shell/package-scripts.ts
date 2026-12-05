import { existsSync } from "node:fs";
import path from "node:path";
import { isScriptPackageManager, readPackageOption } from "./package-options.ts";
import type { ResolvedArg } from "./types.ts";
import { isImplicitPackageCommand } from "./wrappers-pkg.ts";
import { packageManifests, type WorkspaceSelection } from "./package-workspace.ts";

interface ScriptBody {
  readonly cwd: string;
  readonly name: string;
  readonly body: string;
}

interface ScriptInvocation extends WorkspaceSelection {
  readonly name: string | null;
  readonly explicit: boolean;
  readonly shortcut: boolean;
  readonly directory: string | null;
  readonly forwarded: readonly ResolvedArg[];
}

const PNPM_RECURSIVE = new Set(["recursive", "m", "multi"]);
const LIFECYCLE_COMMANDS = new Set(["test", "start", "stop", "restart"]);

function lifecycleShortcut(manager: string, command: string | null | undefined): string | null {
  if (!command || manager === "bun") return null;
  if (manager !== "yarn" && (command === "t" || command === "tst")) return "test";
  return LIFECYCLE_COMMANDS.has(command) ? command : null;
}

function isRun(manager: string, command: string | null | undefined): boolean {
  return (
    command === "run" || ((manager === "npm" || manager === "pnpm") && command === "run-script")
  );
}

function unknownOptionOperand(manager: string, args: readonly ResolvedArg[]): number | undefined {
  for (let index = 0; index < args.length;) {
    const option = readPackageOption(manager, args, index);
    if (!option) break;
    index = option.nextIndex;
    const operand = args[index];
    if (
      option.mightTakeValue &&
      operand &&
      !operand.value?.startsWith("-") &&
      !isRun(manager, operand.value) &&
      isRun(manager, args[index + 1]?.value)
    ) {
      return index;
    }
  }
  return undefined;
}

function scriptInvocation(
  manager: string,
  args: readonly ResolvedArg[],
  guessedOperand?: number,
): ScriptInvocation | null {
  let index = 0;
  let directory: string | null = "";
  let scope: WorkspaceSelection["scope"] = "nearest";
  let includeRoot: boolean | undefined;
  const filters: (string | null)[] = [];
  const forwarded: ResolvedArg[] = [];

  function consumeOption(option = readPackageOption(manager, args, index)): boolean {
    if (!option) return false;
    const { flag, enabled, operand } = option;
    if (
      (manager === "npm" && (flag === "-ws" || flag === "--workspaces")) ||
      (manager === "pnpm" && (flag === "-r" || flag === "--recursive"))
    ) {
      scope = enabled ? "members" : "nearest";
    }
    if (manager === "pnpm" && (flag === "-w" || flag === "--workspace-root")) {
      scope = enabled ? "root" : "nearest";
    }
    if (flag === "--include-workspace-root") includeRoot = enabled;
    index = option.nextIndex === guessedOperand ? option.nextIndex + 1 : option.nextIndex;
    if (option.directory) directory = operand;
    if (option.filter) filters.push(operand && flag === "--exclude" ? `!${operand}` : operand);
    return true;
  }

  while (consumeOption()) continue;
  const subcommand = args[index]?.value;
  if (manager === "pnpm" && subcommand && PNPM_RECURSIVE.has(subcommand)) {
    index++;
    scope = "members";
    while (consumeOption()) continue;
  }
  if (manager === "yarn" && subcommand === "workspace") {
    filters.push(args[index + 1]?.value ?? null);
    index += 2;
  }
  if (manager === "yarn" && subcommand === "workspaces") {
    index++;
    scope = "members";
    if (args[index]?.value === "foreach") {
      index++;
      includeRoot = true;
      while (consumeOption()) continue;
    }
    if (args[index]?.value !== "run") return null;
  }
  const command = args[index]?.value;
  const explicit = isRun(manager, command);
  const shortcut = lifecycleShortcut(manager, command);
  if (explicit) {
    index++;
    while (consumeOption()) continue;
    if (args[index]?.value === "--") index++;
  } else if (
    !shortcut &&
    command !== null &&
    (!command || !isImplicitPackageCommand(manager, command))
  ) {
    return null;
  } else if (command === null && manager !== "pnpm" && manager !== "yarn") {
    return null;
  }

  const script = args[index++];
  if (!script) return null;
  const pnpmCleanup =
    manager === "pnpm" && !explicit && (script.value === "clean" || script.value === "purge");
  if (manager === "npm" || pnpmCleanup) {
    while (index < args.length && args[index]?.value !== "--") {
      const option = readPackageOption(manager, args, index);
      if (!option || (pnpmCleanup && !option.directory && !option.filter)) {
        const argument = args[index++];
        if (argument) forwarded.push(argument);
      } else consumeOption(option);
    }
  }
  forwarded.push(...args.slice(index));
  return {
    name: shortcut ?? script.value,
    explicit: explicit && guessedOperand === undefined,
    shortcut: shortcut !== null,
    directory,
    scope,
    includeRoot,
    filters,
    forwarded,
  };
}

function quoteArgument(argument: ResolvedArg): string {
  const segments = argument.segments ?? [argument.value];
  // Keep unresolved pieces dynamic without re-evaluating their outer shell expansions.
  return segments
    .map((part) => (part === null ? '"$?"' : `'${part.replaceAll("'", "'\\''")}'`))
    .join("");
}

function scriptSuffixes(manager: string, forwarded: readonly ResolvedArg[]): string[] {
  const separator = forwarded.findIndex((argument) => argument.value === "--");
  const quoted = forwarded.map(quoteArgument);
  if (separator < 0) return [quoted.join(" ")];
  const stripped = quoted.toSpliced(separator, 1).join(" ");
  // pnpm and modern Yarn can pass the separator through to positional parameters.
  return manager === "pnpm" || manager === "yarn" ? [stripped, quoted.join(" ")] : [stripped];
}

export function readPackageScriptBodies(
  manager: string,
  args: readonly ResolvedArg[],
  cwd: { readonly cwd: string; readonly unknown: boolean },
  repoRoot: string,
): {
  readonly bodies: readonly ScriptBody[];
  readonly opaque: boolean;
  readonly allScriptsFound?: boolean;
} | null {
  if (!isScriptPackageManager(manager)) return null;
  const invocation = scriptInvocation(manager, args);
  const guessed = unknownOptionOperand(manager, args);
  const alternate = guessed === undefined ? null : scriptInvocation(manager, args, guessed);
  if (!invocation && !alternate) return null;
  const primary = invocation && resolveScriptBodies(manager, invocation, cwd, repoRoot);
  const fallback = alternate && resolveScriptBodies(manager, alternate, cwd, repoRoot);
  if (!primary || !fallback) return primary ?? fallback;
  return {
    bodies: [...primary.bodies, ...fallback.bodies],
    opaque: primary.opaque || fallback.opaque,
    allScriptsFound: primary.allScriptsFound === true && fallback.allScriptsFound === true,
  };
}

function resolveScriptBodies(
  manager: string,
  invocation: ScriptInvocation,
  cwd: { readonly cwd: string; readonly unknown: boolean },
  repoRoot: string,
) {
  const { name, directory, forwarded } = invocation;
  if (name === null || directory === null || (cwd.unknown && !path.isAbsolute(directory))) {
    return { bodies: [], opaque: true };
  }

  const manifests = packageManifests(
    manager,
    repoRoot,
    path.resolve(cwd.cwd, directory),
    invocation,
  );
  const allScriptsFound =
    !manifests.opaque &&
    manifests.packages.length > 0 &&
    manifests.packages.every(
      ({ scripts }) => scripts && Object.hasOwn(scripts, name) && typeof scripts[name] === "string",
    );
  const bodies: ScriptBody[] = [];
  let found = false;
  let opaque = manifests.opaque;
  const suffixes = scriptSuffixes(manager, forwarded);
  for (const manifest of manifests.packages) {
    if (manifest.scripts === null) {
      opaque = true;
      continue;
    }
    const scripts = manifest.scripts ?? {};

    function scriptBody(script: string): unknown {
      return Object.hasOwn(scripts, script) ? scripts[script] : undefined;
    }

    function append(script: string, body: unknown, args: readonly string[] = [""]): void {
      if (body === undefined) return;
      if (typeof body !== "string") {
        opaque = true;
        return;
      }
      for (const suffix of args) {
        bodies.push({
          cwd: manifest.cwd,
          name: script,
          body: suffix ? `${body} ${suffix}` : body,
        });
      }
    }

    function appendLifecycle(script: string, args?: readonly string[]): void {
      let body = scriptBody(script);
      if (
        body === undefined &&
        script === "start" &&
        manager !== "bun" &&
        existsSync(path.join(manifest.cwd, "server.js"))
      ) {
        body = "node server.js";
      }
      if (typeof body !== "string") {
        if (body !== undefined) opaque = true;
        return;
      }
      found = true;
      append(`pre${script}`, scriptBody(`pre${script}`));
      append(script, body, args);
      append(`post${script}`, scriptBody(`post${script}`));
    }

    if (name === "restart" && manager === "npm" && !Object.hasOwn(scripts, name)) {
      found = true;
      append("prerestart", scriptBody("prerestart"));
      appendLifecycle("stop");
      appendLifecycle("start");
      append("postrestart", scriptBody("postrestart"));
      continue;
    }

    const pnpmRestart = name === "restart" && manager === "pnpm" && invocation.shortcut;
    if (pnpmRestart) appendLifecycle("stop", suffixes);
    appendLifecycle(name, suffixes);
    if (pnpmRestart) appendLifecycle("start", suffixes);
  }
  return {
    bodies,
    allScriptsFound,
    opaque: opaque || (!found && (invocation.explicit || !manifests.packages.length)),
  };
}
