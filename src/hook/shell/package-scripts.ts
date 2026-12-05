import path from "node:path";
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
  readonly directory: string | null;
  readonly forwarded: readonly ResolvedArg[];
}

const DIRECTORY_FLAGS: Readonly<Record<string, readonly string[]>> = {
  npm: ["--prefix", "-C"],
  pnpm: ["--dir", "-C"],
  yarn: ["--cwd"],
  bun: ["--cwd"],
};

const VALUE_FLAGS: Readonly<Record<string, readonly string[]>> = {
  npm: ["--loglevel", "--registry", "--userconfig", "--cache"],
  pnpm: ["--reporter", "--store-dir", "--loglevel", "--config", "--workspace-concurrency"],
  yarn: ["--mode", "--config"],
  bun: ["--config", "-c", "--env-file"],
};

const PNPM_RECURSIVE = new Set(["recursive", "m", "multi"]);

function scriptInvocation(manager: string, args: readonly ResolvedArg[]): ScriptInvocation | null {
  const directoryFlags = DIRECTORY_FLAGS[manager];
  if (!Object.hasOwn(DIRECTORY_FLAGS, manager) || !directoryFlags) return null;

  let index = 0;
  let directory: string | null = "";
  let scope: WorkspaceSelection["scope"] = "nearest";
  let includeRoot: boolean | undefined;
  const filters: (string | null)[] = [];
  const forwarded: ResolvedArg[] = [];

  function consumeOption(foreach = false): boolean {
    const argument = args[index];
    const value = argument?.value ?? argument?.segments?.[0];
    if (!value?.startsWith("-") || value === "--") return false;
    const equals = value.indexOf("=");
    const attached = manager === "pnpm" && /^-[CF]./.test(value);
    const end = attached ? 2 : equals;
    const flag = end < 0 ? value : value.slice(0, end);
    const filter =
      ((manager === "pnpm" || manager === "bun") &&
        (flag === "--filter" || flag === "-F" || flag === "--filter-prod")) ||
      (manager === "npm" && (flag === "-w" || flag === "--workspace")) ||
      (foreach && (flag === "--include" || flag === "--exclude"));
    const dir = directoryFlags?.includes(flag);
    const enabled = !value.endsWith("=false");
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
    index++;
    if (dir || filter || VALUE_FLAGS[manager]?.includes(flag)) {
      const operand =
        end < 0
          ? (args[index++]?.value ?? null)
          : (argument?.value?.slice(equals === end ? end + 1 : end) ?? null);
      if (dir) directory = operand;
      if (filter) filters.push(operand && flag === "--exclude" ? `!${operand}` : operand);
    }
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
      while (consumeOption(true)) continue;
    }
    if (args[index]?.value !== "run") return null;
  }
  const command = args[index]?.value;
  const explicit =
    command === "run" || ((manager === "npm" || manager === "pnpm") && command === "run-script");
  if (explicit) {
    index++;
    while (consumeOption()) continue;
    if (args[index]?.value === "--") index++;
  } else if (command !== null && (!command || !isImplicitPackageCommand(manager, command))) {
    return null;
  } else if (command === null && manager !== "pnpm" && manager !== "yarn") {
    return null;
  }

  const script = args[index++];
  if (!script) return null;
  if (manager === "npm") {
    while (index < args.length && args[index]?.value !== "--") {
      if (!consumeOption()) {
        const argument = args[index++];
        if (argument) forwarded.push(argument);
      }
    }
  }
  forwarded.push(...args.slice(index));
  return { name: script.value, explicit, directory, scope, includeRoot, filters, forwarded };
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
): { readonly bodies: readonly ScriptBody[]; readonly opaque: boolean } | null {
  const invocation = scriptInvocation(manager, args);
  if (!invocation) return null;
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
  const bodies: ScriptBody[] = [];
  let found = false;
  let opaque = manifests.opaque;
  const suffixes = scriptSuffixes(manager, forwarded);
  for (const manifest of manifests.packages) {
    const scripts = manifest.scripts;
    if (scripts === null) opaque = true;
    if (!scripts || !Object.hasOwn(scripts, name)) continue;
    const main = scripts[name];
    if (typeof main !== "string") {
      opaque = true;
      continue;
    }
    found = true;
    for (const lifecycle of [`pre${name}`, name, `post${name}`]) {
      if (!Object.hasOwn(scripts, lifecycle)) continue;
      const body = scripts[lifecycle];
      if (typeof body !== "string") {
        opaque = true;
        continue;
      }
      for (const suffix of lifecycle === name ? suffixes : [""]) {
        bodies.push({
          cwd: manifest.cwd,
          name: lifecycle,
          body: suffix ? `${body} ${suffix}` : body,
        });
      }
    }
  }
  return {
    bodies,
    opaque: opaque || (!found && (invocation.explicit || !manifests.packages.length)),
  };
}
