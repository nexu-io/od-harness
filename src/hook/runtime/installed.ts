import { createRequire } from "node:module";
import path from "node:path";
import { parse } from "yaml";
import { HARNESS_PACKAGE, parseProjectJson, record } from "../../cli/agent-project.ts";
import { readOptional } from "./io.ts";

export function parseJsonManifest(text: string): Record<string, unknown> {
  return parseProjectJson(text, "package.json");
}

// Missing files and entries are quiet (undefined). Malformed data needs a warning (null).
function catalogVersion(root: string, name: string): string | null | undefined {
  try {
    const text = readOptional(path.join(root, "pnpm-workspace.yaml"));
    if (text === undefined) return undefined;
    const workspace = record(parse(text, { logLevel: "error" }));
    if (!workspace) return null;
    const catalog = record(workspace["catalog"]);
    const catalogs = record(workspace["catalogs"]);
    if (workspace["catalog"] !== undefined && !catalog) return null;
    if (workspace["catalogs"] !== undefined && !catalogs) return null;
    const selected =
      !name || name === "default" ? (catalog ?? catalogs?.["default"]) : catalogs?.[name];
    if (selected === undefined) return undefined;
    const entries = record(selected);
    if (!entries) return null;
    const version = entries[HARNESS_PACKAGE];
    if (version === undefined) return undefined;
    return typeof version === "string" && version.trim() ? version : null;
  } catch {
    // fail-open: Report unreadable or invalid YAML without echoing file contents.
    return null;
  }
}

export function checkInstalled(root: string): string | undefined {
  const file = path.join(root, "package.json");
  const manifest = readOptional(file);
  if (manifest === undefined) return undefined;
  const declaration = parseJsonManifest(manifest);
  const specifier =
    record(declaration["devDependencies"])?.[HARNESS_PACKAGE] ??
    record(declaration["dependencies"])?.[HARNESS_PACKAGE];
  if (specifier !== undefined && typeof specifier !== "string") {
    throw new Error("Invalid od-harness version in package.json");
  }
  let expected = specifier;
  if (specifier?.startsWith("catalog:")) {
    const version = catalogVersion(root, specifier.slice("catalog:".length));
    if (version === null) {
      return "od-harness could not verify its installed version. Check the catalog in pnpm-workspace.yaml.";
    }
    if (version === undefined) return undefined;
    expected = version;
  }
  const requireFromRepo = createRequire(file);
  let installed: { version?: string };
  try {
    installed = requireFromRepo(`${HARNESS_PACKAGE}/package.json`) as { version?: string };
  } catch {
    return "od-harness could not verify its installed version. Run npm ci or pnpm install --frozen-lockfile.";
  }
  if (expected && expected !== installed.version) {
    return "The installed od-harness version differs from the repository declaration. Run npm ci or pnpm install --frozen-lockfile.";
  }
  return undefined;
}
