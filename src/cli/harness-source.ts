import { parseAllDocuments } from "yaml";
import { HARNESS_PACKAGE, parseProjectJson, readProjectFile, record } from "./agent-project.ts";
import { UsageError } from "./git.ts";

const DEPENDENCY_SECTIONS = ["dependencies", "devDependencies", "optionalDependencies"];
const EXACT_VERSION =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const ALIAS = `npm:${HARNESS_PACKAGE}@`;
const REGISTRY = `https://registry.npmjs.org/${HARNESS_PACKAGE}/-/`;
const LOCAL_DEPENDENCY = /^(?:link|file|portal):/;

function yamlDocuments(root: string, file: string): unknown[] {
  const content = readProjectFile(root, file);
  if (content === undefined) return [];
  try {
    const docs = parseAllDocuments(content);
    if (docs.length > 0 && docs.every((doc) => doc.errors.length === 0)) {
      return docs.map((doc) => doc.toJS());
    }
  } catch {
    throw new UsageError(`${file} must contain valid YAML`);
  }
  throw new UsageError(`${file} must contain valid YAML`);
}

function dependencyEntries(manifest: Record<string, unknown>): [string, unknown][] {
  return DEPENDENCY_SECTIONS.flatMap((section) => Object.entries(record(manifest[section]) ?? {}));
}

function isAlias(value: unknown): value is string {
  return (
    typeof value === "string" && (value.startsWith(ALIAS) || value === `npm:${HARNESS_PACKAGE}`)
  );
}

function overridePackage(selector: string): string {
  return /(?:^|\/)((?:@[^/]+\/)?[^/@]+)(?:@[^/]*)?$/.exec(selector)?.[1] ?? selector;
}

function exactVersion(value: unknown): string | undefined {
  if (typeof value !== "string" || !EXACT_VERSION.test(value)) return undefined;
  const prerelease = value.split("+", 1)[0]?.split("-").slice(1).join("-");
  return prerelease?.split(".").some((identifier) => /^0\d+$/.test(identifier)) ? undefined : value;
}

export function resolveSpecifier(
  workspace: Record<string, unknown> | undefined,
  name: string,
  value: unknown,
): unknown {
  if (typeof value !== "string" || !value.startsWith("catalog:")) return value;
  const catalogName = value.slice("catalog:".length);
  const catalog =
    catalogName === "" || catalogName === "default"
      ? workspace?.["catalog"]
      : record(workspace?.["catalogs"])?.[catalogName];
  return record(catalog)?.[name];
}

function pin(value: unknown): string | undefined {
  return exactVersion(isAlias(value) ? value.slice(ALIAS.length) : value);
}

function readManifest(root: string): Record<string, unknown> {
  const content = readProjectFile(root, "package.json");
  if (content === undefined) throw new UsageError("missing package.json");
  return parseProjectJson(content, "package.json");
}

export function declaredDevTools(root: string): Record<string, unknown> {
  const [workspace] = yamlDocuments(root, "pnpm-workspace.yaml");
  const deps = record(readManifest(root)["devDependencies"]) ?? {};
  return Object.fromEntries(
    Object.entries(deps).map(([name, value]) => [
      name,
      resolveSpecifier(record(workspace), name, value),
    ]),
  );
}

export function declaredHarnessVersions(root: string): (string | undefined)[] {
  const [workspace] = yamlDocuments(root, "pnpm-workspace.yaml");
  return dependencyEntries(readManifest(root))
    .filter(([name]) => name === HARNESS_PACKAGE)
    .map(([name, value]) => pin(resolveSpecifier(record(workspace), name, value)));
}

function overrideEntries(value: unknown): [string, unknown][] {
  const overrides: [string, unknown][] = [];
  for (const [key, entry] of Object.entries(record(value) ?? {})) {
    const name =
      key
        .split(/(?<=[^ |@])>/)
        .at(-1)
        ?.trim() ?? key;
    const children = record(entry);
    if (children) {
      const { ".": version, ...nested } = children;
      if (version !== undefined) overrides.push([name, version]);
      overrides.push(...overrideEntries(nested));
    } else {
      overrides.push([name, entry]);
    }
  }
  return overrides;
}

function hasIntegrity(value: unknown): boolean {
  return typeof value === "string" && /\bsha(?:1|256|384|512)-[A-Za-z0-9+/]+=*(?:\s|$)/.test(value);
}

function checkNpmLock(content: string, pins: Map<string, string>): boolean {
  const lock = parseProjectJson(content, "package-lock.json");
  const packages = record(lock["packages"]);
  const matched = new Set<string>();
  const entries = packages ?? record(lock["dependencies"]) ?? {};
  const visit = (entriesToVisit: Record<string, unknown>, topLevel: boolean): boolean => {
    for (const [key, value] of Object.entries(entriesToVisit)) {
      const entry = record(value);
      const name = packages ? (key.split(/(?:^|\/)node_modules\//).at(-1) ?? key) : key;
      const resolved = entry?.["resolved"];
      const rawVersion = entry?.["version"];
      if (
        name === HARNESS_PACKAGE ||
        entry?.["name"] === HARNESS_PACKAGE ||
        isAlias(rawVersion) ||
        pins.has(name)
      ) {
        const version = pin(rawVersion);
        if (
          !version ||
          resolved !== `${REGISTRY}harness-${version}.tgz` ||
          !hasIntegrity(entry?.["integrity"]) ||
          entry?.["link"] === true
        ) {
          return false;
        }
        const expected = pins.get(name);
        if (expected && (packages ? key === `node_modules/${name}` : topLevel)) {
          if (version !== expected) return false;
          matched.add(name);
        }
      }
      const nested = packages ? undefined : record(entry?.["dependencies"]);
      if (nested && !visit(nested, false)) return false;
    }
    return true;
  };
  return visit(entries, true) && matched.size === pins.size;
}

function namesLocalHarness(value: unknown): boolean {
  if (typeof value !== "string" || !LOCAL_DEPENDENCY.test(value)) return false;
  const target = value.slice(value.indexOf(":") + 1).replaceAll("\\", "/");
  return `/${target}/`.includes(`/${HARNESS_PACKAGE}/`);
}

function checkPnpmLock(
  documents: unknown[],
  pins: Map<string, string>,
  workspace: Record<string, unknown> | undefined,
): boolean {
  const lock = documents
    .map(record)
    .findLast(
      (doc) =>
        record(doc?.["importers"])?.["."] !== undefined && record(doc?.["packages"]) !== undefined,
    );
  const importers = record(lock?.["importers"]);
  if (!importers || !record(importers["."])) return false;
  const versions = new Set<string>();
  for (const [key, value] of Object.entries(record(lock?.["packages"]) ?? {})) {
    if (!key.startsWith(`${HARNESS_PACKAGE}@`)) continue;
    const version = exactVersion(key.slice(HARNESS_PACKAGE.length + 1).split("(")[0]);
    const resolution = record(record(value)?.["resolution"]);
    if (
      !version ||
      !resolution ||
      !hasIntegrity(resolution["integrity"]) ||
      ["tarball", "directory", "repo", "type"].some((field) => field in resolution)
    )
      return false;
    versions.add(version);
  }
  const matched = new Set<string>();
  const prefix = `${HARNESS_PACKAGE}@`;
  for (const [directory, importer] of Object.entries(importers)) {
    for (const [name, value] of dependencyEntries(record(importer) ?? {})) {
      const entry = record(value);
      const locked = entry?.["version"];
      const reference = typeof locked === "string" ? locked.split("(")[0] : undefined;
      const specifier = resolveSpecifier(workspace, name, entry?.["specifier"]);
      const named = reference?.startsWith(prefix);
      if (
        name !== HARNESS_PACKAGE &&
        !pins.has(name) &&
        !named &&
        !isAlias(specifier) &&
        !isAlias(locked) &&
        !namesLocalHarness(specifier) &&
        !namesLocalHarness(locked)
      ) {
        continue;
      }
      const version = named
        ? reference?.slice(prefix.length)
        : name === HARNESS_PACKAGE
          ? reference
          : undefined;
      const expected = directory === "." ? pins.get(name) : undefined;
      if (
        version === undefined ||
        !versions.has(version) ||
        (typeof specifier === "string" && LOCAL_DEPENDENCY.test(specifier)) ||
        (expected !== undefined && version !== expected)
      ) {
        return false;
      }
      if (expected !== undefined) matched.add(name);
    }
  }
  return matched.size === pins.size;
}

export function checkHarnessSource(root: string): string[] {
  const manifest = readManifest(root);
  const [workspaceDocument] = yamlDocuments(root, "pnpm-workspace.yaml");
  const workspace = record(workspaceDocument);
  const errors: string[] = [];
  const pins = new Map<string, string>();
  for (const [name, specifier] of dependencyEntries(manifest)) {
    const resolved = resolveSpecifier(workspace, name, specifier);
    if (name !== HARNESS_PACKAGE && !isAlias(resolved)) continue;
    const version = pin(resolved);
    if (!version || (pins.has(name) && pins.get(name) !== version)) {
      errors.push(
        `package.json must pin ${HARNESS_PACKAGE} to one exact npm version or catalog entry.`,
      );
    } else {
      pins.set(name, version);
    }
  }
  for (const overrides of [
    manifest["overrides"],
    record(manifest["pnpm"])?.["overrides"],
    manifest["resolutions"],
    workspace?.["overrides"],
  ]) {
    for (const [selector, specifier] of overrideEntries(overrides)) {
      const name = overridePackage(selector);
      const resolved = resolveSpecifier(workspace, name, specifier);
      if ((name === HARNESS_PACKAGE || pins.has(name) || isAlias(resolved)) && !pin(resolved)) {
        errors.push(
          `package.json overrides and resolutions for ${HARNESS_PACKAGE} must use an exact npm version.`,
        );
      }
    }
  }
  if (errors.length > 0) return errors;
  if (!pins.has(HARNESS_PACKAGE)) {
    return [
      `Declare ${HARNESS_PACKAGE} under its original name in package.json and pin it to an exact npm version or catalog entry.`,
    ];
  }
  const npmLock = readProjectFile(root, "package-lock.json");
  const pnpmLock = yamlDocuments(root, "pnpm-lock.yaml");
  if (npmLock === undefined && pnpmLock.length === 0) {
    return [
      `Commit package-lock.json or pnpm-lock.yaml with the registry resolution for ${HARNESS_PACKAGE}.`,
    ];
  }
  if (npmLock !== undefined && !checkNpmLock(npmLock, pins)) {
    errors.push(
      `package-lock.json must resolve ${HARNESS_PACKAGE} from registry.npmjs.org at the pinned version with integrity.`,
    );
  }
  if (pnpmLock.length > 0 && !checkPnpmLock(pnpmLock, pins, workspace)) {
    errors.push(
      `pnpm-lock.yaml must resolve ${HARNESS_PACKAGE} from the npm registry at the pinned version with integrity.`,
    );
  }
  return errors;
}
