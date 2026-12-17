import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  type OpenApiCompatConfig,
  type OpenApiCompatMode,
  type OpenApiSpecConfig,
  parseOpenApiCompatSettings,
  readOpenApiCompatConfig,
} from "../openapi/config.ts";
import {
  diffOpenApi,
  findOpenApiLine,
  parseOpenApiDocument,
  scanOpenEnumFields,
  type OpenApiFinding,
} from "../openapi/diff.ts";
import { HARNESS_CONFIG, HarnessConfigError } from "./config.ts";
import type { Diagnostic, GateOutcome } from "./diagnostic.ts";
import {
  EnvironmentError,
  UsageError,
  gateMergeBase,
  movesSince,
  comparisonBase,
  showFile,
} from "./git.ts";

const DOCS = "https://github.com/nexu-io/od-harness/blob/main/docs/openapi-compat.md";

export interface OpenApiCompatOptions {
  cwd: string;
  base?: string;
  mergeBase?: string;
  specs?: string[];
  mode?: OpenApiCompatMode;
}

export interface OpenApiCompatResult extends GateOutcome {
  summary: string;
}

function resolveComparisonCommit(cwd: string, base?: string, merge?: string): string {
  if (base !== undefined && merge !== undefined) {
    throw new UsageError("use either --base or --merge-base, not both");
  }
  if (merge !== undefined) return gateMergeBase(cwd, merge);
  if (base !== undefined) return comparisonBase(cwd, base, { direct: true });
  throw new UsageError("openapi-compat requires --base <ref> or --merge-base <ref>");
}

function normalizeCliSpec(specPath: string): string {
  const normalized = specPath.replace(/^\.\//, "");
  if (
    !normalized ||
    /^(?:\/|.*(?:^|\/)\.\.(?:\/|$))/.test(normalized) ||
    /[\0\\]/.test(normalized)
  ) {
    throw new UsageError(`--spec must be a repository-relative path: ${JSON.stringify(specPath)}`);
  }
  return normalized;
}

function readWorkingFile(cwd: string, relPath: string): string | null {
  const full = path.join(cwd, relPath);
  const stat = lstatSync(full, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) {
    throw new EnvironmentError(
      `OpenAPI spec path is not a regular file: ${JSON.stringify(relPath)}`,
    );
  }
  return readFileSync(full, "utf8");
}

function readBaseOpenApiConfig(cwd: string, commit: string): OpenApiCompatConfig | undefined {
  const source = showFile(cwd, commit, HARNESS_CONFIG);
  if (source === null) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    // fail-open: malformed base config cannot prevent validating the working tree.
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  try {
    return parseOpenApiCompatSettings(
      parsed as Record<string, unknown>,
      `${commit.slice(0, 12)}:${HARNESS_CONFIG}`,
    );
  } catch {
    // fail-open: legacy base config shapes should not block fixes in the working tree.
    return undefined;
  }
}

function toDiagnostic(
  spec: OpenApiSpecConfig,
  finding: OpenApiFinding,
  headSource: string,
  effectiveMode: OpenApiCompatMode,
  fileOverride?: string,
): Diagnostic {
  const blocking = finding.direction !== "forward" && effectiveMode === "enforce";
  const prefix = effectiveMode === "shadow" && finding.direction !== "forward" ? "[shadow] " : "";
  const file = fileOverride ?? spec.path;
  return {
    file,
    line: headSource ? findOpenApiLine(headSource, finding.searchKey) : 1,
    kind: "openapi-compat",
    rule: `openapi-compat/${finding.rule}`,
    severity: blocking ? "error" : "notice",
    message: `${prefix}[${spec.id}] ${finding.message}`,
    fix: finding.fix,
    exemption:
      'Set "mode": "shadow" for this spec in .harness/config.json during observation, or version the route.',
    docs: DOCS,
  };
}

function pushFinding(
  diagnostic: Diagnostic,
  diagnostics: Diagnostic[],
  errors: string[],
  notes: string[],
): void {
  diagnostics.push(diagnostic);
  const entry = `${diagnostic.file}:${diagnostic.line ?? 1}: ${diagnostic.message}`;
  if (diagnostic.severity === "error") errors.push(`${entry} Fix: ${diagnostic.fix}`);
  else notes.push(entry);
}

export function runOpenApiCompat(options: OpenApiCompatOptions): OpenApiCompatResult {
  const commit = resolveComparisonCommit(options.cwd, options.base, options.mergeBase);
  const config = readOpenApiCompatConfig(options.cwd);
  const configuredByPath = new Map(config.specs.map((spec) => [spec.path, spec]));
  const explicitSpecs = options.specs !== undefined && options.specs.length > 0;
  const specs: OpenApiSpecConfig[] = explicitSpecs
    ? [...new Set(options.specs!.map(normalizeCliSpec))].map((specPath) => {
        const configured = configuredByPath.get(specPath);
        if (configured) {
          return { ...configured, mode: options.mode ?? configured.mode };
        }
        return {
          id: specPath,
          path: specPath,
          mode: options.mode ?? config.mode,
          openEnumFields: [...config.openEnumFields],
        };
      })
    : config.specs.map((spec) => ({
        ...spec,
        mode: options.mode ?? spec.mode,
      }));

  const moves = movesSince(options.cwd, commit);
  const movedFromTo = new Map<string, string>();
  for (const [to, from] of moves) movedFromTo.set(from, to);

  const diagnostics: Diagnostic[] = [];
  const errors: string[] = [];
  const notes: string[] = [];
  let changedSpecs = 0;

  if (!explicitSpecs) {
    const baseConfig = readBaseOpenApiConfig(options.cwd, commit);
    if (baseConfig) {
      const headConfigSource = readWorkingFile(options.cwd, HARNESS_CONFIG) ?? "";
      for (const baseSpec of baseConfig.specs) {
        const movedTarget = movedFromTo.get(baseSpec.path);
        const retained =
          configuredByPath.has(baseSpec.path) ||
          (movedTarget !== undefined && configuredByPath.has(movedTarget));
        if (retained) continue;
        changedSpecs++;
        const finding: OpenApiFinding = {
          direction: "backward",
          rule: "removed-configured-spec",
          location: baseSpec.path,
          searchKey: baseSpec.path,
          message: `Removed OpenAPI specification ${JSON.stringify(baseSpec.path)} from ${HARNESS_CONFIG}.`,
          fix: `Keep ${JSON.stringify(baseSpec.path)} registered under openapiCompat.specs in ${HARNESS_CONFIG}, or obtain owner review for retiring the contract.`,
        };
        const effectiveMode = options.mode ?? baseSpec.mode;
        pushFinding(
          toDiagnostic(baseSpec, finding, headConfigSource, effectiveMode, HARNESS_CONFIG),
          diagnostics,
          errors,
          notes,
        );
      }
    }
  }

  if (specs.length === 0 && errors.length === 0) {
    throw new HarnessConfigError(
      `No OpenAPI specs selected. Configure openapiCompat.specs in ${HARNESS_CONFIG} or pass --spec <path>.`,
    );
  }

  for (const spec of specs) {
    const previousPath = moves.get(spec.path) ?? spec.path;
    const baseSource = showFile(options.cwd, commit, previousPath);
    const headSource = readWorkingFile(options.cwd, spec.path);

    if (baseSource === null && headSource === null) {
      throw new EnvironmentError(
        `OpenAPI spec ${JSON.stringify(spec.path)} does not exist at base ${commit.slice(0, 12)} or in the working tree.`,
      );
    }

    if (baseSource !== null && headSource === null) {
      changedSpecs++;
      const finding: OpenApiFinding = {
        direction: "backward",
        rule: "removed-spec",
        location: spec.path,
        searchKey: spec.path,
        message: `Removed OpenAPI specification ${JSON.stringify(spec.path)}.`,
        fix: "Restore the OpenAPI contract file or update openapiCompat.specs in .harness/config.json.",
      };
      pushFinding(toDiagnostic(spec, finding, "", spec.mode), diagnostics, errors, notes);
      continue;
    }

    if (baseSource === null && headSource !== null) {
      changedSpecs++;
      const headDoc = parseOpenApiDocument(headSource, spec.path);
      notes.push(
        `New OpenAPI spec ${JSON.stringify(spec.path)} (no baseline at ${commit.slice(0, 12)}).`,
      );
      for (const finding of scanOpenEnumFields(headDoc, spec.openEnumFields)) {
        pushFinding(toDiagnostic(spec, finding, headSource, spec.mode), diagnostics, errors, notes);
      }
      continue;
    }

    if (baseSource === null || headSource === null) continue;

    if (baseSource === headSource) {
      if (spec.openEnumFields.length > 0) {
        const headDoc = parseOpenApiDocument(headSource, spec.path);
        for (const finding of scanOpenEnumFields(headDoc, spec.openEnumFields)) {
          pushFinding(
            toDiagnostic(spec, finding, headSource, spec.mode),
            diagnostics,
            errors,
            notes,
          );
        }
      }
      continue;
    }

    changedSpecs++;
    const baseDoc = parseOpenApiDocument(baseSource, `${commit.slice(0, 12)}:${previousPath}`);
    const headDoc = parseOpenApiDocument(headSource, spec.path);
    const findings = diffOpenApi(baseDoc, headDoc, spec.openEnumFields);
    for (const finding of findings) {
      pushFinding(toDiagnostic(spec, finding, headSource, spec.mode), diagnostics, errors, notes);
    }
  }

  const noticeCount = diagnostics.filter((item) => item.severity === "notice").length;
  const errorCount = diagnostics.filter((item) => item.severity === "error").length;
  const summary = `${specs.length} spec(s) checked (${changedSpecs} changed, ${errorCount} error(s), ${noticeCount} notice(s))`;
  return {
    ok: errorCount === 0,
    errors,
    diagnostics,
    notes,
    summary,
  };
}
