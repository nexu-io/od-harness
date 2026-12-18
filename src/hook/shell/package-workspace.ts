import { globSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { parse, YAMLParseError } from "yaml";
import { readOptional } from "../runtime/io.ts";

interface PackageManifest {
  readonly cwd: string;
  readonly name: string | undefined;
  readonly scripts: Record<string, unknown> | undefined | null;
  readonly workspaces: unknown;
}

export interface WorkspaceSelection {
  readonly scope: "nearest" | "members" | "root";
  readonly includeRoot: boolean | undefined;
  readonly filters: readonly (string | null)[];
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

// Keep I/O failures distinct from absent manifests and invalid syntax, even
// when a different workspace member has a readable script.
export class ManifestReadError extends Error {}

function readManifestText(file: string): string | undefined {
  try {
    return readOptional(file);
  } catch {
    throw new ManifestReadError("Could not read package manifest");
  }
}

function readManifest(cwd: string): PackageManifest | undefined {
  const text = readManifestText(path.join(cwd, "package.json"));
  if (text === undefined) return undefined;
  const data = record(JSON.parse(text.replace(/^\uFEFF+/, "")));
  if (!data) throw new SyntaxError("Invalid package manifest");
  return {
    cwd,
    name: typeof data["name"] === "string" ? data["name"] : undefined,
    scripts: Object.hasOwn(data, "scripts") ? (record(data["scripts"]) ?? null) : undefined,
    workspaces: data["workspaces"],
  };
}

function inside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function nearestManifest(root: string, cwd: string): PackageManifest[] {
  for (let dir = cwd; inside(root, dir); dir = path.dirname(dir)) {
    const manifest = readManifest(dir);
    if (manifest) return [manifest];
    if (dir === root) break;
  }
  return [];
}

function workspacePatterns(patterns: unknown): string[] {
  if (!Array.isArray(patterns) || !patterns.every((item) => typeof item === "string")) {
    throw new SyntaxError("Invalid workspace package patterns");
  }
  return patterns;
}

function workspace(manager: string, root: string, cwd: string) {
  if (manager === "pnpm") {
    for (let dir = cwd; ; dir = path.dirname(dir)) {
      const text = readManifestText(path.join(dir, "pnpm-workspace.yaml"));
      if (text !== undefined) {
        const config: unknown = parse(text, { logLevel: "silent" });
        if (config !== null && !record(config))
          throw new SyntaxError("Invalid pnpm workspace manifest");
        return {
          root: dir,
          patterns: workspacePatterns(record(config)?.["packages"] ?? ["**"]),
          includeRoot: record(config)?.["includeWorkspaceRoot"] === true,
        };
      }
      if (dir === root) break;
    }
  }
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    const workspaces = readManifest(dir)?.workspaces;
    if (workspaces !== undefined) {
      return {
        root: dir,
        patterns: workspacePatterns(record(workspaces)?.["packages"] ?? workspaces),
        includeRoot: false,
      };
    }
    if (dir === root) break;
  }
  return { root, patterns: [], includeRoot: false };
}

function absent(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function workspaceDirectories(root: string, patterns: readonly string[]): Set<string> {
  const dirs = new Set<string>();
  const excluded = patterns.filter((pattern) => pattern.startsWith("!")).map((p) => p.slice(1));
  for (const pattern of patterns) {
    const target = path.resolve(root, pattern);
    if (pattern.startsWith("!") || !inside(root, target)) continue;
    // globSync silently skips unreadable subtrees. Match directories themselves
    // and check every prefix, including intermediate matches of **.
    const relative = path.relative(root, target);
    const prefixes: string[] = [];
    for (let dir = relative; dir && dir !== "."; dir = path.dirname(dir)) {
      prefixes.push(path.join(dir, "/"));
    }
    const candidates = globSync(prefixes, {
      cwd: root,
      exclude: ["**/node_modules", "**/.git"],
    });
    const manifest = path.join(relative, "package.json");
    for (const directory of new Set([".", ...candidates])) {
      const member = path.matchesGlob(path.join(directory, "package.json"), manifest);
      if (member && excluded.some((p) => path.matchesGlob(directory, p))) continue;
      try {
        const cwd = realpathSync.native(path.resolve(root, directory));
        if (!inside(root, cwd)) continue;
        readdirSync(cwd);
        if (member) dirs.add(cwd);
      } catch (error) {
        if (!absent(error)) throw error;
      }
    }
  }
  return dirs;
}

function workspaceFilter(manager: string, cwd: string, root: string, selector: string | null) {
  if (!selector) return null;
  const exclude = selector.startsWith("!");
  const pattern = exclude ? selector.slice(1) : selector;
  if (pattern.includes("...") || /\[[^\]]*\]$/.test(pattern)) return null;
  const braced = pattern.startsWith("{") && pattern.endsWith("}");
  const target = braced ? pattern.slice(1, -1) : pattern;
  const directory = braced || /^(?:\.{1,2}(?:\/|$))/.test(target) || path.isAbsolute(target);
  const pathOrName = manager === "npm" || manager === "bun";
  return {
    exclude,
    matches(manifest: PackageManifest) {
      if ((directory || pathOrName) && path.matchesGlob(manifest.cwd, path.resolve(cwd, target))) {
        return true;
      }
      if (pathOrName && path.matchesGlob(path.relative(root, manifest.cwd), target)) return true;
      if (directory) return false;
      const name = manifest.name ?? "";
      return (
        path.matchesGlob(name, pattern) ||
        (!pattern.includes("/") && path.matchesGlob(path.posix.basename(name), pattern))
      );
    },
  };
}

function selectedManifests(
  manager: string,
  root: string,
  cwd: string,
  selection: WorkspaceSelection,
) {
  const layout = workspace(manager, root, cwd);
  if (selection.scope === "root") {
    return { packages: nearestManifest(layout.root, layout.root), opaque: false };
  }
  const filters = selection.filters.map((selector) =>
    workspaceFilter(manager, cwd, layout.root, selector),
  );
  const known = filters.filter((filter) => filter !== null);
  const includes = known.filter((filter) => !filter.exclude);
  const excludes = known.filter((filter) => filter.exclude);
  const packages: PackageManifest[] = [];
  let opaque = filters.some((filter) => filter === null);
  if (filters.length && !known.length) return { packages, opaque };

  const dirs = workspaceDirectories(layout.root, layout.patterns);
  const includeRoot =
    selection.includeRoot ??
    (selection.scope === "members" ? layout.includeRoot : manager !== "npm");
  if (includeRoot) dirs.add(layout.root);
  else dirs.delete(layout.root);
  for (const dir of dirs) {
    try {
      const manifest = readManifest(dir);
      if (
        manifest &&
        (includes.length === 0 || includes.some((filter) => filter.matches(manifest))) &&
        !excludes.some((filter) => filter.matches(manifest))
      ) {
        packages.push(manifest);
      }
    } catch (error) {
      if (error instanceof ManifestReadError) throw error;
      opaque = true;
    }
  }
  return { packages, opaque };
}

export function packageManifests(
  manager: string,
  repoRoot: string,
  cwd: string,
  selection: WorkspaceSelection,
): { readonly packages: readonly PackageManifest[]; readonly opaque: boolean } {
  try {
    const root = realpathSync.native(repoRoot);
    const directory = realpathSync.native(cwd);
    if (inside(root, directory)) {
      return selection.scope !== "nearest" || selection.filters.length > 0
        ? selectedManifests(manager, root, directory, selection)
        : { packages: nearestManifest(root, directory), opaque: false };
    }
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof YAMLParseError || absent(error))) {
      throw new ManifestReadError("Could not read package manifest");
    }
  }
  return { packages: [], opaque: true };
}
