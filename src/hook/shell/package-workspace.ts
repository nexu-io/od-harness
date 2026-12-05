import { globSync, realpathSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { readOptional } from "../runtime/io.ts";

interface PackageManifest {
  readonly cwd: string;
  readonly name: string | undefined;
  readonly scripts: Record<string, unknown> | undefined | null;
  readonly workspaces: unknown;
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function readManifest(cwd: string): PackageManifest | undefined {
  const text = readOptional(path.join(cwd, "package.json"));
  if (text === undefined) return undefined;
  const data = record(JSON.parse(text));
  if (!data) throw new Error("Invalid package manifest");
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
    throw new Error("Invalid workspace package patterns");
  }
  return patterns;
}

function workspace(root: string, cwd: string) {
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    const text = readOptional(path.join(dir, "pnpm-workspace.yaml"));
    if (text !== undefined) {
      const config: unknown = parse(text, { logLevel: "silent" });
      if (config !== null && !record(config)) throw new Error("Invalid pnpm workspace manifest");
      return { root: dir, patterns: workspacePatterns(record(config)?.["packages"] ?? ["**"]) };
    }
    if (dir === root) break;
  }
  const workspaces = readManifest(root)?.workspaces;
  return {
    root,
    patterns: workspacePatterns(record(workspaces)?.["packages"] ?? workspaces ?? []),
  };
}

function workspaceDirectories(root: string, patterns: readonly string[]): Set<string> {
  const dirs = new Set([root]);
  const excluded = patterns.filter((pattern) => pattern.startsWith("!")).map((p) => p.slice(1));
  for (const pattern of patterns) {
    if (pattern.startsWith("!") || !inside(root, path.resolve(root, pattern))) continue;
    const files = globSync(path.join(pattern, "package.json"), {
      cwd: root,
      exclude: ["**/node_modules", "**/.git"],
    });
    for (const file of files) {
      const directory = path.dirname(file);
      if (!excluded.some((p) => path.matchesGlob(directory, p))) {
        const cwd = realpathSync.native(path.resolve(root, directory));
        if (inside(root, cwd)) dirs.add(cwd);
      }
    }
  }
  return dirs;
}

function workspaceFilter(cwd: string, selector: string | null) {
  if (!selector) return null;
  const exclude = selector.startsWith("!");
  const pattern = exclude ? selector.slice(1) : selector;
  if (pattern.includes("...") || /\[[^\]]*\]$/.test(pattern)) return null;
  const target = pattern.startsWith("{") && pattern.endsWith("}") ? pattern.slice(1, -1) : pattern;
  const directory = /^(?:\.{1,2}(?:\/|$))/.test(target) || path.isAbsolute(target);
  return {
    exclude,
    matches(manifest: PackageManifest) {
      if (directory) return path.matchesGlob(manifest.cwd, path.resolve(cwd, target));
      const name = manifest.name ?? "";
      return (
        path.matchesGlob(name, pattern) ||
        (!pattern.includes("/") && path.matchesGlob(path.posix.basename(name), pattern))
      );
    },
  };
}

function filteredManifests(root: string, cwd: string, selectors: readonly (string | null)[]) {
  const filters = selectors.map((selector) => workspaceFilter(cwd, selector));
  const known = filters.filter((filter) => filter !== null);
  const includes = known.filter((filter) => !filter.exclude);
  const excludes = known.filter((filter) => filter.exclude);
  const packages: PackageManifest[] = [];
  let opaque = filters.some((filter) => filter === null);
  if (includes.length + excludes.length === 0) return { packages, opaque };

  const { root: workspaceRoot, patterns } = workspace(root, cwd);
  for (const dir of workspaceDirectories(workspaceRoot, patterns)) {
    try {
      const manifest = readManifest(dir);
      if (
        manifest &&
        (includes.length === 0 || includes.some((filter) => filter.matches(manifest))) &&
        !excludes.some((filter) => filter.matches(manifest))
      ) {
        packages.push(manifest);
      }
    } catch {
      opaque = true;
    }
  }
  return { packages, opaque };
}

export function packageManifests(
  repoRoot: string,
  cwd: string,
  filters: readonly (string | null)[],
): { readonly packages: readonly PackageManifest[]; readonly opaque: boolean } {
  try {
    const root = realpathSync.native(repoRoot);
    const directory = realpathSync.native(cwd);
    if (inside(root, directory)) {
      return filters.length > 0
        ? filteredManifests(root, directory, filters)
        : { packages: nearestManifest(root, directory), opaque: false };
    }
  } catch {
    return { packages: [], opaque: true };
  }
  return { packages: [], opaque: true };
}
