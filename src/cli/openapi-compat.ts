import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  type OpenApiCompatMode,
  type OpenApiSpecConfig,
  readOpenApiCompatConfig,
} from "../openapi/config.ts";
import {
  diffOpenApi,
  findOpenApiLine,
  parseOpenApiDocument,
  scanOpenEnumFields,
  type OpenApiFinding,
} from "../openapi/diff.ts";
import type { Diagnostic, GateOutcome } from "./diagnostic.ts";
import {
  EnvironmentError,
  UsageError,
  mergeBase,
  movesSince,
  resolveRef,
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
  if (merge !== undefined) return mergeBase(cwd, merge);
  if (base !== undefined) return resolveRef(cwd, base);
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

function toDiagnostic(
  spec: OpenApiSpecConfig,
  finding: OpenApiFinding,
  headSource: string,
  effectiveMode: OpenApiCompatMode,
): Diagnostic {
  const blocking = finding.direction !== "forward" && effectiveMode === "enforce";
  const prefix = effectiveMode === "shadow" && finding.direction !== "forward" ? "[shadow] " : "";
  return {
    file: spec.path,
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

export function runOpenApiCompat(options: OpenApiCompatOptions): OpenApiCompatResult {
  const commit = resolveComparisonCommit(options.cwd, options.base, options.mergeBase);
  const config = readOpenApiCompatConfig(options.cwd);
  const specs: OpenApiSpecConfig[] =
    options.specs && options.specs.length > 0
      ? [...new Set(options.specs.map(normalizeCliSpec))].map((specPath) => ({
          id: specPath,
          path: specPath,
          mode: options.mode ?? config.mode,
          openEnumFields: [...config.openEnumFields],
        }))
      : config.specs.map((spec) => ({
          ...spec,
          mode: options.mode ?? spec.mode,
        }));

  if (specs.length === 0) {
    return {
      ok: true,
      errors: [],
      diagnostics: [],
      notes: ["No OpenAPI specs configured in .harness/config.json or passed via --spec."],
      summary: "0 specs checked",
    };
  }

  const moves = movesSince(options.cwd, commit);
  const diagnostics: Diagnostic[] = [];
  const errors: string[] = [];
  const notes: string[] = [];
  let changedSpecs = 0;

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
      const diagnostic = toDiagnostic(spec, finding, "", spec.mode);
      diagnostics.push(diagnostic);
      if (diagnostic.severity === "error") errors.push(`${spec.path}: ${diagnostic.message}`);
      else notes.push(`${spec.path}: ${diagnostic.message}`);
      continue;
    }

    if (baseSource === null && headSource !== null) {
      changedSpecs++;
      const headDoc = parseOpenApiDocument(headSource, spec.path);
      notes.push(
        `New OpenAPI spec ${JSON.stringify(spec.path)} (no baseline at ${commit.slice(0, 12)}).`,
      );
      for (const finding of scanOpenEnumFields(headDoc, spec.openEnumFields)) {
        const diagnostic = toDiagnostic(spec, finding, headSource, spec.mode);
        diagnostics.push(diagnostic);
        if (diagnostic.severity === "error") {
          errors.push(
            `${spec.path}:${diagnostic.line ?? 1}: ${diagnostic.message} Fix: ${diagnostic.fix}`,
          );
        } else {
          notes.push(`${spec.path}:${diagnostic.line ?? 1}: ${diagnostic.message}`);
        }
      }
      continue;
    }

    if (baseSource === headSource || baseSource === null || headSource === null) continue;

    changedSpecs++;
    const baseDoc = parseOpenApiDocument(baseSource, `${commit.slice(0, 12)}:${previousPath}`);
    const headDoc = parseOpenApiDocument(headSource, spec.path);
    const findings = diffOpenApi(baseDoc, headDoc, spec.openEnumFields);
    for (const finding of findings) {
      const diagnostic = toDiagnostic(spec, finding, headSource, spec.mode);
      diagnostics.push(diagnostic);
      const entry = `${spec.path}:${diagnostic.line ?? 1}: ${diagnostic.message}`;
      if (diagnostic.severity === "error") errors.push(`${entry} Fix: ${diagnostic.fix}`);
      else notes.push(entry);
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
