import { HARNESS_CONFIG, HarnessConfigError, readHarnessSettings } from "../cli/config.ts";

export type OpenApiCompatMode = "enforce" | "shadow";

export interface OpenApiSpecConfig {
  id: string;
  path: string;
  mode: OpenApiCompatMode;
  openEnumFields: string[];
}

export interface OpenApiCompatConfig {
  mode: OpenApiCompatMode;
  openEnumFields: string[];
  specs: OpenApiSpecConfig[];
}

const SAFE_RELATIVE_PATH = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[^\0\\]+$/;
const SECTION_KEYS = new Set(["mode", "openEnumFields", "specs"]);
const SPEC_KEYS = new Set(["id", "path", "mode", "openEnumFields"]);

function invalid(label: string, key: string, expected: string): never {
  throw new HarnessConfigError(`${label}: openapiCompat.${key} must be ${expected}`);
}

function rejectUnknownKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
  section: string,
): void {
  const unknown = Object.keys(record)
    .filter((key) => !allowed.has(key))
    .toSorted();
  if (unknown.length > 0) {
    throw new HarnessConfigError(
      `${label}: unknown key(s) in ${section}: ${unknown.join(", ")} (expected ${[...allowed].toSorted().join(", ")})`,
    );
  }
}

function readMode(
  value: unknown,
  label: string,
  key: string,
  fallback: OpenApiCompatMode,
): OpenApiCompatMode {
  if (value === undefined) return fallback;
  if (value !== "enforce" && value !== "shadow") invalid(label, key, '"enforce" or "shadow"');
  return value;
}

function readFieldPatterns(
  value: unknown,
  label: string,
  key: string,
  fallback: string[],
): string[] {
  if (value === undefined) return fallback;
  if (
    !Array.isArray(value) ||
    !value.every(
      (item) => typeof item === "string" && item.trim().length > 0 && !/[\r\n\0]/.test(item),
    )
  ) {
    invalid(label, key, "an array of non-empty field name patterns");
  }
  return value as string[];
}

function readSpecPath(value: unknown, label: string, key: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    invalid(label, key, "a repository-relative path");
  }
  const normalized = value.replace(/^\.\//, "");
  if (!SAFE_RELATIVE_PATH.test(normalized)) {
    invalid(label, key, "a repository-relative path without '..' or backslashes");
  }
  return normalized;
}

function readSpecEntry(
  entry: unknown,
  index: number,
  label: string,
  defaults: { mode: OpenApiCompatMode; openEnumFields: string[] },
): OpenApiSpecConfig {
  const key = `specs[${index}]`;
  if (typeof entry === "string") {
    const specPath = readSpecPath(entry, label, key);
    return {
      id: specPath,
      path: specPath,
      mode: defaults.mode,
      openEnumFields: [...defaults.openEnumFields],
    };
  }
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    invalid(label, key, "a path string or spec object");
  }
  const item = entry as Record<string, unknown>;
  rejectUnknownKeys(item, SPEC_KEYS, label, `openapiCompat.${key}`);
  const specPath = readSpecPath(item.path, label, `${key}.path`);
  let id = specPath;
  if (item.id !== undefined) {
    if (typeof item.id !== "string" || item.id.trim() === "") {
      invalid(label, `${key}.id`, "a non-empty string");
    }
    id = item.id.trim();
  }
  const mode = readMode(item.mode, label, `${key}.mode`, defaults.mode);
  const openEnumFields = readFieldPatterns(
    item.openEnumFields,
    label,
    `${key}.openEnumFields`,
    defaults.openEnumFields,
  );
  return { id, path: specPath, mode, openEnumFields: [...openEnumFields] };
}

export function parseOpenApiCompatSettings(
  settings: Record<string, unknown>,
  label: string = HARNESS_CONFIG,
): OpenApiCompatConfig {
  const raw = settings.openapiCompat;
  if (raw === undefined) return { mode: "enforce", openEnumFields: [], specs: [] };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new HarnessConfigError(`${label}: "openapiCompat" must be an object`);
  }
  const section = raw as Record<string, unknown>;
  rejectUnknownKeys(section, SECTION_KEYS, label, "openapiCompat");
  const mode = readMode(section.mode, label, "mode", "enforce");
  const openEnumFields = readFieldPatterns(section.openEnumFields, label, "openEnumFields", []);
  const rawSpecs = section.specs;
  if (rawSpecs === undefined) return { mode, openEnumFields, specs: [] };
  if (!Array.isArray(rawSpecs)) invalid(label, "specs", "an array of spec paths or objects");
  const specs = rawSpecs.map((entry, index) =>
    readSpecEntry(entry, index, label, { mode, openEnumFields }),
  );
  const seenPaths = new Set<string>();
  const seenIds = new Set<string>();
  for (const spec of specs) {
    if (seenPaths.has(spec.path)) {
      throw new HarnessConfigError(
        `${label}: duplicate openapiCompat spec path ${JSON.stringify(spec.path)}`,
      );
    }
    if (seenIds.has(spec.id)) {
      throw new HarnessConfigError(
        `${label}: duplicate openapiCompat spec id ${JSON.stringify(spec.id)}`,
      );
    }
    seenPaths.add(spec.path);
    seenIds.add(spec.id);
  }
  return { mode, openEnumFields, specs };
}

export function readOpenApiCompatConfig(cwd: string): OpenApiCompatConfig {
  return parseOpenApiCompatSettings(readHarnessSettings(cwd), HARNESS_CONFIG);
}

export function matchesFieldPattern(fieldName: string, patterns: readonly string[]): boolean {
  const target = fieldName.toLowerCase();
  for (const pattern of patterns) {
    const escaped = pattern
      .toLowerCase()
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replaceAll("*", ".*")
      .replaceAll("?", ".");
    if (new RegExp(`^${escaped}$`).test(target)) return true;
  }
  return false;
}
