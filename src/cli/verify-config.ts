import { childEnv } from "./child-env.ts";
import {
  evidenceRules,
  type EvidenceRule,
  HARNESS_CONFIG,
  HARNESS_CONFIG_KEYS,
  printableKey,
  HarnessConfigError,
  readHarnessSettings,
} from "./config.ts";
import { mergeBase } from "./git.ts";

interface Command {
  findingExitCodes?: number[];
  id: string;
  run: string;
}

interface Project extends Command {
  paths: string[];
}

interface Extra extends Command {
  when: "always" | string[];
  quick: boolean;
}

export interface TestProject {
  findingExitCodes?: number[];
  id: string;
  runner: "vitest" | "node-test";
  paths: string[];
  roots: string[];
  config: string | undefined;
  glob: string | undefined;
  run: string | undefined;
}

export interface VerifyConfig {
  base: string | undefined;
  lint: boolean;
  size: boolean;
  ratchet: boolean;
  clones: boolean;
  unused: boolean;
  openapiCompat: boolean;
  prepare: { run: string; when: "typecheck" | "tests" | "typecheck|tests" }[];
  typecheck: Project[];
  tests: TestProject[];
  extra: Extra[];
  evidence: EvidenceRule[];
  agentsDocs: { paths: string[] } | undefined;
}

function invalid(key: string, expected: string): never {
  throw new HarnessConfigError(`${HARNESS_CONFIG}: verify.${key} must be ${expected}`);
}

function record(value: unknown, key: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new HarnessConfigError(`${HARNESS_CONFIG}: ${key} must be an object`);
  }
  return value as Record<string, unknown>;
}

function string(value: unknown, key: string): string {
  if (typeof value !== "string" || value.trim() === "") invalid(key, "a non-empty string");
  return value;
}

function optional(value: unknown, key: string): string | undefined {
  return value === undefined ? undefined : string(value, key);
}

function paths(value: unknown, key: string, fallback: string[]): string[] {
  if (value === undefined) return fallback;
  if (!Array.isArray(value)) invalid(key, "an array of paths");
  return value.map((item) => string(item, key));
}

function enabled(value: unknown, key: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") invalid(key, "a boolean");
  return value;
}

function entries<T>(
  value: unknown,
  section: string,
  read: (item: Record<string, unknown>, key: string) => T,
): T[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) invalid(section, "an array of objects");
  return value.map((item, index) => {
    const key = `${section}[${index}]`;
    return read(record(item, `verify.${key}`), key);
  });
}

function knownKeys(item: Record<string, unknown>, key: string, keys: string): void {
  const allowed = new Set(keys.split(" "));
  for (const field of Object.keys(item)) {
    if (!allowed.has(field))
      throw new HarnessConfigError(`${HARNESS_CONFIG}: unknown key ${key}.${field}`);
  }
}

function commandCodes(
  item: Record<string, unknown>,
  key: string,
  strict: boolean,
): { findingExitCodes?: number[] } {
  if (!strict) return {};
  const codes = item.findingExitCodes;
  if (codes === undefined) return { findingExitCodes: [] };
  if (
    item.run === undefined ||
    !Array.isArray(codes) ||
    !codes.every((code) => Number.isInteger(code) && code >= 1 && code <= 125)
  )
    invalid(`${key}.findingExitCodes`, "an array of exit codes from 1 to 125 on a run command");
  return { findingExitCodes: codes };
}

function project(item: Record<string, unknown>, key: string): Project {
  return {
    id: string(item.id, `${key}.id`),
    run: string(item.run, `${key}.run`),
    paths: paths(item.paths, `${key}.paths`, ["**"]),
  };
}

export function readVerifyConfig(cwd: string, strict = false): VerifyConfig {
  const settings = readHarnessSettings(cwd);
  if (strict) {
    const unknown = Object.keys(settings).filter((key) => !HARNESS_CONFIG_KEYS.includes(key));
    if (unknown.length)
      throw new HarnessConfigError(
        `${HARNESS_CONFIG}: unknown key ${unknown.map(printableKey).join(", ")}`,
      );
  }
  const config = settings.verify === undefined ? {} : record(settings.verify, "verify");
  if (strict) {
    knownKeys(
      config,
      "verify",
      "base lint size ratchet clones unused openapiCompat prepare typecheck tests extra evidence agentsDocs",
    );
    const sections = {
      prepare: "run when",
      typecheck: "id run paths findingExitCodes",
      tests: "id runner paths roots config glob run findingExitCodes",
      extra: "id run when quick findingExitCodes",
      evidence: "id kind paths run ci",
    };
    for (const [name, keys] of Object.entries(sections)) {
      entries(config[name], name, (item, key) => knownKeys(item, `verify.${key}`, keys));
    }
  }
  const agentsDocs =
    config.agentsDocs === undefined ? undefined : record(config.agentsDocs, "verify.agentsDocs");
  if (strict && agentsDocs) knownKeys(agentsDocs, "verify.agentsDocs", "paths");
  return {
    base: optional(config.base, "base"),
    lint: enabled(config.lint, "lint", true),
    size: enabled(config.size, "size", true),
    ratchet: enabled(config.ratchet, "ratchet", true),
    clones: enabled(config.clones, "clones", false),
    unused: enabled(config.unused, "unused", false),
    openapiCompat: enabled(config.openapiCompat, "openapiCompat", false),
    prepare: entries(config.prepare, "prepare", (item, key) => {
      const when = item.when ?? "typecheck|tests";
      if (when !== "typecheck" && when !== "tests" && when !== "typecheck|tests") {
        invalid(`${key}.when`, "typecheck, tests or typecheck|tests");
      }
      return { run: string(item.run, `${key}.run`), when };
    }),
    typecheck: entries(config.typecheck, "typecheck", (item, key) => ({
      ...project(item, key),
      ...commandCodes(item, key, strict),
    })),
    tests: entries(config.tests, "tests", (item, key) => {
      const { runner } = item;
      if (runner !== "vitest" && runner !== "node-test")
        invalid(`${key}.runner`, "vitest or node-test");
      return {
        id: string(item.id, `${key}.id`),
        runner,
        ...commandCodes(item, key, strict),
        paths: paths(item.paths, `${key}.paths`, ["**"]),
        roots: paths(item.roots, `${key}.roots`, []),
        config: optional(item.config, `${key}.config`),
        glob: optional(item.glob, `${key}.glob`),
        run: optional(item.run, `${key}.run`),
      };
    }),
    evidence: evidenceRules(config),
    extra: entries(config.extra, "extra", (item, key) => ({
      ...commandCodes(item, key, strict),
      id: string(item.id, `${key}.id`),
      run: string(item.run, `${key}.run`),
      when:
        item.when === undefined || item.when === "always"
          ? "always"
          : paths(Array.isArray(item.when) ? item.when : [item.when], `${key}.when`, []),
      quick: enabled(item.quick, `${key}.quick`, false),
    })),
    agentsDocs:
      agentsDocs === undefined
        ? undefined
        : {
            paths: paths(agentsDocs.paths, "agentsDocs.paths", []),
          },
  };
}

export function verifyBase(
  cwd: string,
  flag: string | undefined,
  configured: string | undefined,
  env: NodeJS.ProcessEnv = childEnv({}),
  read?: Parameters<typeof mergeBase>[2],
): string {
  const envBase = env.OD_HARNESS_BASE?.trim() || undefined;
  const ref = flag ?? envBase ?? configured ?? "origin/main";
  return mergeBase(cwd, ref, read);
}
