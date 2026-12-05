import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parse, parseAllDocuments } from "yaml";

type Fields = Record<string, unknown>;

const harness = "@opendesignai/harness";
const npmAlias = `npm:${harness}`;
const registry = `https://registry.npmjs.org/${harness}/-/`;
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

function isHarnessSelector(selector: string): boolean {
  return /(?:^|[>/])@opendesignai\/harness(?:@[^>/]*)?$/.test(selector);
}

function isHarnessAlias(spec: string): boolean {
  return spec === npmAlias || spec.startsWith(`${npmAlias}@`);
}

function checkSpec(selector: string, spec: unknown, source: string, workspace: Fields): boolean {
  const isHarness = isHarnessSelector(selector);
  let version = text(spec);
  if (version.startsWith("catalog:")) {
    const name = version.slice("catalog:".length);
    const catalog = object(name ? object(workspace.catalogs)[name] : workspace.catalog);
    const dependency = selector.split(">").at(-1) ?? selector;
    const key = isHarness ? harness : (dependency.split(/(?<=.)@/)[0] ?? dependency);
    version = text(catalog[key]);
    source += " via pnpm-workspace.yaml";
  }
  const alias = isHarnessAlias(version);
  if (!isHarness && !alias) return false;
  const pin = alias ? version.slice(npmAlias.length + 1) : version;
  if (!isExact(pin)) throw new Error(`${source} must pin ${harness} to an exact registry version.`);
  return true;
}

function checkOverrides(value: unknown, source: string, workspace: Fields, parent = ""): void {
  for (const [key, spec] of Object.entries(object(value))) {
    const selector = key === "." ? parent : key;
    if (spec && typeof spec === "object" && !Array.isArray(spec)) {
      checkOverrides(spec, source, workspace, selector);
    } else {
      checkSpec(selector, spec, source, workspace);
    }
  }
}

function checkManifest(manifest: Fields, workspace: Fields): Set<string> {
  const harnessNames = new Set([harness]);
  for (const section of sections) {
    for (const [name, spec] of Object.entries(object(manifest[section]))) {
      if (checkSpec(name, spec, `package.json ${section}`, workspace)) harnessNames.add(name);
    }
  }
  checkOverrides(manifest.overrides, "package.json overrides", workspace);
  checkOverrides(object(manifest.pnpm).overrides, "package.json pnpm.overrides", workspace);
  checkOverrides(manifest.resolutions, "package.json resolutions", workspace);
  checkOverrides(workspace.overrides, "pnpm-workspace.yaml overrides", workspace);
  return harnessNames;
}

function pnpmPin(reference: string): string {
  const qualified = reference.replace(/^\/?@opendesignai\/harness[@/]/, "");
  return qualified.split(/[(_]/, 1)[0] ?? "";
}

function checkPnpm(lock: Fields, workspace: Fields, harnessNames: Set<string>): void {
  const registryPins = new Set<string>();
  for (const [key, value] of Object.entries(object(lock.packages))) {
    if (!/^\/?@opendesignai\/harness[@/]/.test(key) && object(value).name !== harness) continue;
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
        if (targetsHarness || name === harness || (importer === "." && harnessNames.has(name))) {
          checkReference(reference);
        }
      }
    }
  }
  for (const value of Object.values(object(lock.snapshots ?? lock.packages))) {
    const entry = object(value);
    for (const section of ["dependencies", "optionalDependencies"]) {
      for (const [name, reference] of Object.entries(object(entry[section]))) {
        if (name === harness || /^\/?@opendesignai\/harness[@/]/.test(text(reference))) {
          checkReference(reference);
        }
      }
    }
  }
  checkOverrides(lock.overrides, "pnpm-lock.yaml overrides", workspace);
}

function checkNpm(lock: Fields, harnessNames: Set<string>): void {
  const packages = object(lock.packages);
  const aliasPaths = new Set([...harnessNames].map((name) => `node_modules/${name}`));
  for (const [location, value] of Object.entries(packages)) {
    for (const section of sections) {
      for (const [name, spec] of Object.entries(object(object(value)[section]))) {
        if (!isHarnessAlias(text(spec))) continue;
        let directory = location || ".";
        for (;;) {
          const candidate = path.posix.join(directory, "node_modules", name);
          if (Object.hasOwn(packages, candidate)) {
            aliasPaths.add(candidate);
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
      (aliasPaths.has(location) ||
        location.endsWith(`/node_modules/${harness}`) ||
        entry.name === harness ||
        text(entry.resolved).startsWith(registry))
    ) {
      checkResolution(entry);
    }
  }

  function checkDependencies(value: unknown, root = true): void {
    for (const [name, dependency] of Object.entries(object(value))) {
      const entry = object(dependency);
      if (
        name === harness ||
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
  const workspace = existsSync("pnpm-workspace.yaml")
    ? read("pnpm-workspace.yaml", (contents) => mapping(parse(contents) as unknown))
    : {};
  const harnessNames = checkManifest(manifest, workspace);
  if (existsSync("pnpm-lock.yaml")) {
    const documents = read("pnpm-lock.yaml", (contents) =>
      parseAllDocuments(contents).map((document) => {
        if (document.errors.length > 0) throw document.errors[0];
        return mapping(document.toJS());
      }),
    );
    for (const lock of documents) checkPnpm(lock, workspace, harnessNames);
  }
  if (existsSync("package-lock.json")) {
    checkNpm(
      read("package-lock.json", (contents) => mapping(JSON.parse(contents))),
      harnessNames,
    );
  }
} catch (error) {
  const message = error instanceof Error ? error.message : "Cannot check the harness source.";
  const escaped = message.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
  console.error(`::error title=harness-gates::${escaped}`);
  process.exitCode = 1;
}
