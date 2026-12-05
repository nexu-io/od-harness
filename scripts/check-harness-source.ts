import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parse, parseAllDocuments } from "yaml";

type Fields = Record<string, unknown>;

const harness = "@opendesignai/harness";
const npmAlias = `npm:${harness}`;
const registry = `https://registry.npmjs.org/${harness}/-/`;
const pnpmPackage = /^\/?@opendesignai\/harness[@/]/i;
const sections = ["dependencies", "devDependencies", "optionalDependencies"];
const exact =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function object(value: unknown): Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Fields)
    : {};
}

function read<Result>(file: string, decode: (contents: string) => Result): Result {
  try {
    return decode(readFileSync(file, "utf8"));
  } catch {
    throw new Error(`Cannot read or parse ${file}.`);
  }
}

function mapping(value: unknown): Fields {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Expected a mapping.");
  }
  return object(value);
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function isExact(version: string): boolean {
  const match = exact.exec(version);
  return match !== null && !match[4]?.split(".").some((part) => /^0\d+$/.test(part));
}

function isHarnessName(name: string): boolean {
  return name.toLowerCase() === harness;
}

function isHarnessAlias(spec: string): boolean {
  const normalized = spec.toLowerCase();
  return normalized === npmAlias || normalized.startsWith(`${npmAlias}@`);
}

function checkSpec(selector: string, spec: unknown, source: string, workspace: Fields): boolean {
  const dependency = (selector.split(/(?<=[^ |@])>|>\s+(?=@)/).at(-1) ?? selector).trim();
  const qualifiedName =
    /(?:^|\/)(@opendesignai\/harness)(?:@[^/]*)?$/i.exec(dependency)?.[1] ??
    dependency.split(/(?<=.)@/, 1)[0] ??
    dependency;
  const isHarness = isHarnessName(qualifiedName);
  let version = text(spec);
  if (/^catalog:/i.test(version)) {
    const name = version.slice("catalog:".length);
    const catalogs = object(workspace.catalogs);
    const catalog = object(
      !name || name.toLowerCase() === "default"
        ? (workspace.catalog ?? catalogs.default)
        : catalogs[name],
    );
    const key = isHarness && !Object.hasOwn(catalog, qualifiedName) ? harness : qualifiedName;
    version = text(catalog[key]);
    source += " via pnpm-workspace.yaml";
  }
  const alias = isHarnessAlias(version);
  if (!isHarness && !alias) return false;
  const pin = alias ? version.slice(npmAlias.length + 1) : version;
  if (!isExact(pin)) throw new Error(`${source} must pin ${harness} to an exact registry version.`);
  return true;
}

function checkOverrides(value: unknown, source: string, workspace: Fields, parent = ""): boolean {
  let found = false;
  for (const [key, spec] of Object.entries(object(value))) {
    const selector = key === "." ? parent : key;
    if (spec && typeof spec === "object" && !Array.isArray(spec)) {
      if (checkOverrides(spec, source, workspace, selector)) found = true;
    } else {
      if (checkSpec(selector, spec, source, workspace)) found = true;
    }
  }
  return found;
}

function rejectPatch(source: string): never {
  throw new Error(`${source} must not patch ${harness}.`);
}

function checkPatchedDependencies(value: unknown, source: string): void {
  if (Object.keys(object(value)).some((key) => isHarnessName(key) || pnpmPackage.test(key))) {
    rejectPatch(source);
  }
}

function repositoryDirectories(): string[] {
  const directories = [process.cwd()];
  let directory = process.cwd();
  while (!existsSync(path.join(directory, ".git"))) {
    const parent = path.dirname(directory);
    if (parent === directory) return directories.slice(0, 1);
    directories.push(parent);
    directory = parent;
  }
  return directories;
}

function isPublicRegistry(url: unknown): boolean {
  return /^https:\/\/registry\.npmjs\.org\/?$/i.test(text(url).trim());
}

function checkRegistry(settings: Fields, source: string): void {
  const entries = Object.entries(settings);
  const registries = Object.entries(object(settings.registries));
  const scope = "@opendesignai";
  const key = `${scope}:registry`;
  const urlsFor = (name: string, scopeName: string) =>
    registries.flatMap(([url, config]) => {
      if (url.toLowerCase() === name) return [config];
      const scopes = object(config).scopes;
      return Array.isArray(scopes) && scopes.some((item) => text(item).toLowerCase() === scopeName)
        ? [url]
        : [];
    });
  const scoped = [
    ...entries.filter(([name]) => name.toLowerCase() === key).map(([, url]) => url),
    ...urlsFor(scope, scope),
  ];
  const defaults = [
    ...entries.filter(([name]) => name.toLowerCase() === "registry").map(([, url]) => url),
    ...urlsFor("default", "@"),
  ];
  if (
    scoped.some((url) => !isPublicRegistry(url)) ||
    (!isPublicRegistry(settings[key]) && defaults.some((url) => !isPublicRegistry(url)))
  ) {
    throw new Error(`${source} must use https://registry.npmjs.org/ for ${harness}.`);
  }
}

function readNpmrc(contents: string): Fields {
  return Object.fromEntries(
    [
      ...contents.matchAll(
        /^\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^=;#\r\n]+?))[^\S\r\n]*=[^\S\r\n]*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^;#\r\n]*))/gm,
      ),
    ].map(([, quotedKey, singleKey, key, quotedValue, singleValue, value]) => [
      (quotedKey ?? singleKey ?? key ?? "").trim(),
      (quotedValue ?? singleValue ?? value ?? "").trim(),
    ]),
  );
}

function checkManifest(manifest: Fields, workspace: Fields): Set<string> {
  const harnessNames = new Set<string>();
  for (const section of sections) {
    for (const [name, spec] of Object.entries(object(manifest[section]))) {
      if (checkSpec(name, spec, `package.json ${section}`, workspace)) harnessNames.add(name);
    }
  }
  const pnpm = object(manifest.pnpm);
  checkPatchedDependencies(pnpm.patchedDependencies, "package.json pnpm.patchedDependencies");
  for (const [source, overrides] of [
    ["package.json overrides", manifest.overrides],
    ["package.json pnpm.overrides", pnpm.overrides],
    ["package.json resolutions", manifest.resolutions],
    ["pnpm-workspace.yaml overrides", workspace.overrides],
  ] as const) {
    if (checkOverrides(overrides, source, workspace)) harnessNames.add(harness);
  }
  return harnessNames;
}

function pnpmPin(reference: string): string {
  const qualified = reference.replace(pnpmPackage, "");
  return qualified.split(/[(_]/, 1)[0] ?? "";
}

function checkPnpmPatch(reference: string, source: string): void {
  if (/^[^(_]+[(_]patch_hash=/.test(reference.replace(pnpmPackage, ""))) rejectPatch(source);
}

function checkPnpm(lock: Fields, workspace: Fields, harnessNames: Set<string>): boolean {
  checkPatchedDependencies(lock.patchedDependencies, "pnpm-lock.yaml patchedDependencies");
  let found = checkOverrides(lock.overrides, "pnpm-lock.yaml overrides", workspace);
  for (const catalog of Object.values(object(lock.catalogs))) {
    for (const [name, value] of Object.entries(object(catalog))) {
      if (checkSpec(name, object(value).specifier, "pnpm-lock.yaml catalogs", workspace))
        found = true;
    }
  }
  const registryPins = new Set<string>();
  for (const [key, value] of Object.entries(object(lock.packages))) {
    if (!pnpmPackage.test(key) && !isHarnessName(text(object(value).name))) continue;
    checkPnpmPatch(key, "pnpm-lock.yaml packages");
    const pin = pnpmPin(key);
    const resolution = object(object(value).resolution);
    if (
      !isExact(pin) ||
      !text(resolution.integrity).trim() ||
      ["tarball", "directory", "repo"].some((field) => Object.hasOwn(resolution, field))
    ) {
      throw new Error(`pnpm-lock.yaml must resolve ${harness} from the registry with integrity.`);
    }
    registryPins.add(pin);
  }

  function checkReference(reference: unknown): void {
    found = true;
    checkPnpmPatch(text(reference), "pnpm-lock.yaml");
    if (!registryPins.has(pnpmPin(text(reference)))) {
      throw new Error(`pnpm-lock.yaml must resolve ${harness} from the registry with integrity.`);
    }
  }

  const importers = lock.importers === undefined ? { ".": lock } : object(lock.importers);
  for (const [importer, project] of Object.entries(importers)) {
    const fields = object(project);
    for (const section of [...sections, "configDependencies"]) {
      for (const [name, value] of Object.entries(object(fields[section]))) {
        const entry = object(value);
        const reference = entry.version ?? value;
        const spec = entry.specifier ?? object(fields.specifiers)[name];
        const targetsHarness =
          spec !== undefined && checkSpec(name, spec, "pnpm-lock.yaml", workspace);
        if (
          targetsHarness ||
          isHarnessName(name) ||
          pnpmPackage.test(text(reference)) ||
          (importer === "." && harnessNames.has(name))
        ) {
          checkReference(reference);
        }
      }
    }
  }
  for (const [key, value] of Object.entries(object(lock.snapshots ?? lock.packages))) {
    if (pnpmPackage.test(key)) checkPnpmPatch(key, "pnpm-lock.yaml snapshots");
    const entry = object(value);
    for (const section of ["dependencies", "optionalDependencies"]) {
      for (const [name, reference] of Object.entries(object(entry[section]))) {
        if (isHarnessName(name) || pnpmPackage.test(text(reference))) {
          checkReference(reference);
        }
      }
    }
  }
  return found || registryPins.size > 0;
}

function checkNpm(lock: Fields, harnessNames: Set<string>): void {
  const packages = object(lock.packages);
  const aliasPaths = new Set([...harnessNames].map((name) => `node_modules/${name.toLowerCase()}`));
  for (const [location, value] of Object.entries(packages)) {
    const local = !`/${location}/`.includes("/node_modules/");
    if (
      local &&
      location &&
      !path.posix.isAbsolute(location) &&
      !location.split("/").includes("..")
    ) {
      const file = path.join(location, "package.json");
      if (existsSync(file)) {
        const manifest = read(file, (contents) => mapping(JSON.parse(contents)));
        for (const section of sections) {
          for (const [name, spec] of Object.entries(object(manifest[section]))) {
            checkSpec(name, spec, `${file} ${section}`, {});
          }
        }
      }
    }
    for (const section of sections) {
      for (const [name, spec] of Object.entries(object(object(value)[section]))) {
        if (local) checkSpec(name, spec, `package-lock.json packages[${location}] ${section}`, {});
        if (!isHarnessAlias(text(spec))) continue;
        let directory = location || ".";
        for (;;) {
          const candidate = path.posix.join(directory, "node_modules", name);
          if (Object.hasOwn(packages, candidate)) {
            aliasPaths.add(candidate.toLowerCase());
            if (local && candidate === `node_modules/${name}`) harnessNames.add(name);
            break;
          }
          const parent = path.posix.dirname(directory);
          if (parent === directory) break;
          directory = parent;
        }
      }
    }
  }

  function checkResolution(entry: Fields): void {
    const url = text(entry.resolved);
    if (
      !url.startsWith(registry) ||
      !new URL(url).href.startsWith(registry) ||
      !text(entry.integrity).trim() ||
      entry.link === true
    ) {
      throw new Error(`package-lock.json must resolve ${harness} from ${registry} with integrity.`);
    }
  }

  for (const [location, value] of Object.entries(packages)) {
    const entry = object(value);
    if (
      location &&
      (aliasPaths.has(location.toLowerCase()) ||
        `/${location.toLowerCase()}`.endsWith(`/node_modules/${harness}`) ||
        isHarnessName(text(entry.name)) ||
        text(entry.resolved).startsWith(registry))
    ) {
      checkResolution(entry);
    }
  }

  function checkDependencies(value: unknown, root = true): void {
    for (const [name, dependency] of Object.entries(object(value))) {
      const entry = object(dependency);
      if (
        isHarnessName(name) ||
        isHarnessAlias(text(entry.version)) ||
        (root && harnessNames.has(name))
      ) {
        checkResolution(entry);
      }
      checkDependencies(entry.dependencies, false);
    }
  }
  checkDependencies(lock.dependencies);
}

try {
  const manifest = read("package.json", (contents) => mapping(JSON.parse(contents)));
  const directories = repositoryDirectories();
  const workspaces = directories
    .map((directory) => path.join(directory, "pnpm-workspace.yaml"))
    .filter(existsSync)
    .map((file) => ({
      file,
      settings: read(file, (contents) => mapping(parse(contents) as unknown)),
    }));
  const workspace = workspaces[0]?.settings ?? {};
  const harnessNames = checkManifest(manifest, workspace);
  if (existsSync("pnpm-lock.yaml")) {
    for (const { settings } of workspaces) {
      checkPatchedDependencies(
        settings.patchedDependencies,
        "pnpm-workspace.yaml patchedDependencies",
      );
    }
    const documents = read("pnpm-lock.yaml", (contents) =>
      parseAllDocuments(contents).map((document) => {
        if (document.errors.length > 0) throw document.errors[0];
        return mapping(document.toJS());
      }),
    );
    let found = harnessNames.size > 0;
    for (const lock of documents) {
      if (checkPnpm(lock, workspace, harnessNames)) found = true;
    }
    if (found) {
      for (const { file, settings } of workspaces) checkRegistry(settings, file);
      for (const directory of directories) {
        const file = path.join(directory, ".npmrc");
        if (existsSync(file)) checkRegistry(read(file, readNpmrc), file);
      }
    }
  }
  if (existsSync("package-lock.json")) {
    checkNpm(
      read("package-lock.json", (contents) => mapping(JSON.parse(contents))),
      harnessNames,
    );
  }
  if (process.argv.includes("--bin-packages")) console.log(JSON.stringify([...harnessNames]));
} catch (error) {
  const message = error instanceof Error ? error.message : "Cannot check the harness source.";
  const escaped = message.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
  console.error(`::error title=harness-gates::${escaped}`);
  process.exitCode = 1;
}
