import { type OpenApiDocument, isRecord, resolveNode, stableSerialize } from "./schema.ts";
import {
  type OpenApiFinding,
  diffSchemas,
  inspectOpenEnumSchema,
  reportUnresolved,
  sameUnresolvedNode,
} from "./schema-diff.ts";

export { parseOpenApiDocument } from "./schema.ts";
export type { OpenApiFinding } from "./schema-diff.ts";

interface ParameterSpec {
  name: string;
  location: string;
  required: boolean;
  schema: Record<string, unknown> | undefined;
}

interface MediaEntry {
  raw: unknown;
  schema: Record<string, unknown> | undefined;
  unresolvedRef: string | undefined;
}

const HTTP_METHODS = ["get", "post", "put", "patch", "delete", "head", "options", "trace"] as const;

// Compare each explicitly named success code against its effective schema,
// then compare the fallback once for all remaining success codes.
function successStatuses(base: Record<string, unknown>, head: Record<string, unknown>): string[] {
  const statuses = new Set(
    [...Object.keys(base), ...Object.keys(head)].filter((key) => /^2\d\d$/.test(key)),
  );
  if (statuses.size < 100) statuses.add("2XX");
  return [...statuses].toSorted();
}

function successResponse(responses: Record<string, unknown>, status: string): unknown {
  return responses[status] ?? responses["2XX"] ?? responses["2xx"];
}

function collectParameters(
  doc: OpenApiDocument,
  pathItem: Record<string, unknown>,
  operation: Record<string, unknown>,
): { params: Map<string, ParameterSpec>; unresolved: { ref: string; raw: unknown }[] } {
  const params = new Map<string, ParameterSpec>();
  const unresolved: { ref: string; raw: unknown }[] = [];
  const addList = (list: unknown): void => {
    if (!Array.isArray(list)) return;
    for (const raw of list) {
      const node = resolveNode(doc, raw);
      if (node.status === "unresolved") {
        unresolved.push({ ref: node.ref, raw });
        continue;
      }
      if (node.status !== "resolved") continue;
      const param = node.value;
      if (typeof param.name !== "string" || typeof param.in !== "string") continue;
      const name = param.in === "header" ? param.name.toLowerCase() : param.name;
      const key = `${param.in}:${name}`;
      params.set(key, {
        name: param.name,
        location: param.in,
        required: param.required === true || param.in === "path",
        schema: isRecord(param.schema) ? param.schema : undefined,
      });
    }
  };
  addList(pathItem.parameters);
  addList(operation.parameters);
  return { params, unresolved };
}

function extractMediaEntries(
  doc: OpenApiDocument,
  container: Record<string, unknown> | undefined,
): Map<string, MediaEntry> {
  const map = new Map<string, MediaEntry>();
  if (!container || !isRecord(container.content)) return map;
  for (const [mediaType, rawMedia] of Object.entries(container.content)) {
    const node = resolveNode(doc, rawMedia);
    if (node.status === "unresolved") {
      map.set(mediaType, { raw: rawMedia, schema: undefined, unresolvedRef: node.ref });
      continue;
    }
    if (node.status === "resolved") {
      map.set(mediaType, {
        raw: rawMedia,
        schema: isRecord(node.value.schema) ? node.value.schema : undefined,
        unresolvedRef: undefined,
      });
    }
  }
  return map;
}

export function scanOpenEnumFields(
  doc: OpenApiDocument,
  openEnumFields: readonly string[],
): OpenApiFinding[] {
  if (openEnumFields.length === 0) return [];
  const findings: OpenApiFinding[] = [];
  for (const routePath of Object.keys(doc.paths).toSorted()) {
    const pathNode = resolveNode(doc, doc.paths[routePath]);
    if (pathNode.status !== "resolved") continue;
    const pathItem = pathNode.value;
    for (const method of HTTP_METHODS) {
      const op = pathItem[method];
      if (!isRecord(op)) continue;
      const opLabel = `${method.toUpperCase()} ${routePath}`;
      for (const param of collectParameters(doc, pathItem, op).params.values()) {
        if (!param.schema) continue;
        inspectOpenEnumSchema(
          doc,
          openEnumFields,
          param.schema,
          `${opLabel} param(${param.location}:${param.name})`,
          param.name,
          0,
          new Set(),
          findings,
        );
      }
      const reqNode = resolveNode(doc, op.requestBody);
      if (reqNode.status === "resolved") {
        for (const [mediaType, entry] of extractMediaEntries(doc, reqNode.value)) {
          if (entry.schema) {
            inspectOpenEnumSchema(
              doc,
              openEnumFields,
              entry.schema,
              `${opLabel} requestBody(${mediaType})`,
              undefined,
              0,
              new Set(),
              findings,
            );
          }
        }
      }
    }
  }
  return findings;
}

function diffMediaMaps(
  baseDoc: OpenApiDocument,
  headDoc: OpenApiDocument,
  baseMedia: Map<string, MediaEntry>,
  headMedia: Map<string, MediaEntry>,
  mode: "request" | "response",
  ownerLabel: string,
  routePath: string,
  findings: OpenApiFinding[],
): void {
  for (const mediaType of [...baseMedia.keys()].toSorted()) {
    const before = baseMedia.get(mediaType)!;
    const after = headMedia.get(mediaType);
    const location = `${ownerLabel}(${mediaType})`;
    if (!after) {
      findings.push({
        direction: "backward",
        rule: mode === "request" ? "removed-request-media-type" : "removed-response-media-type",
        location,
        searchKey: routePath,
        message: `Removed ${mode} content type ${JSON.stringify(mediaType)} at ${ownerLabel}.`,
        fix: `Keep supporting ${mode} content type ${JSON.stringify(mediaType)} for older clients.`,
      });
      continue;
    }
    if (before.unresolvedRef || after.unresolvedRef) {
      if (!sameUnresolvedNode(baseDoc, headDoc, before.raw, after.raw)) {
        reportUnresolved(
          findings,
          location,
          routePath,
          after.unresolvedRef ?? before.unresolvedRef!,
        );
      }
      continue;
    }
    if (before.schema && !after.schema) {
      if (mode === "response") {
        findings.push({
          direction: "backward",
          rule: "removed-response-schema",
          location,
          searchKey: routePath,
          message: `Removed response schema for ${location}.`,
          fix: "Keep documenting and returning the response schema for older clients.",
        });
      }
      continue;
    }
    if (!before.schema && after.schema) {
      if (mode === "request") {
        diffSchemas(baseDoc, headDoc, {}, after.schema, {
          mode: "request",
          location,
          searchKey: routePath,
          findings,
        });
      }
      continue;
    }
    if (before.schema && after.schema) {
      diffSchemas(baseDoc, headDoc, before.schema, after.schema, {
        mode,
        location,
        searchKey: routePath,
        findings,
      });
    }
  }
}

export function diffOpenApi(
  baseDoc: OpenApiDocument,
  headDoc: OpenApiDocument,
  openEnumFields: readonly string[] = [],
): OpenApiFinding[] {
  const findings: OpenApiFinding[] = [];
  const allPaths = [
    ...new Set([...Object.keys(baseDoc.paths), ...Object.keys(headDoc.paths)]),
  ].toSorted();

  for (const routePath of allPaths) {
    const basePathRaw = baseDoc.paths[routePath];
    const headPathRaw = headDoc.paths[routePath];
    if (basePathRaw !== undefined && headPathRaw === undefined) {
      findings.push({
        direction: "backward",
        rule: "removed-path",
        location: routePath,
        searchKey: routePath,
        message: `Removed endpoint path ${JSON.stringify(routePath)}.`,
        fix: "Keep serving the legacy route until older clients and external callers stop using it.",
      });
      continue;
    }
    if (basePathRaw === undefined && headPathRaw !== undefined) {
      findings.push({
        direction: "forward",
        rule: "added-path",
        location: routePath,
        searchKey: routePath,
        message: `Added endpoint path ${JSON.stringify(routePath)}.`,
        fix: "Deploy the server before clients call the new endpoint.",
      });
      continue;
    }
    if (sameUnresolvedNode(baseDoc, headDoc, basePathRaw, headPathRaw)) continue;
    const basePathNode = resolveNode(baseDoc, basePathRaw);
    const headPathNode = resolveNode(headDoc, headPathRaw);
    if (basePathNode.status === "unresolved" || headPathNode.status === "unresolved") {
      reportUnresolved(
        findings,
        routePath,
        routePath,
        headPathNode.status === "unresolved"
          ? headPathNode.ref
          : (basePathNode as { ref: string }).ref,
      );
      continue;
    }
    if (basePathNode.status !== "resolved" || headPathNode.status !== "resolved") continue;
    const basePath = basePathNode.value;
    const headPath = headPathNode.value;

    for (const method of HTTP_METHODS) {
      const baseOp = basePath[method];
      const headOp = headPath[method];
      const opLabel = `${method.toUpperCase()} ${routePath}`;
      if (isRecord(baseOp) && !isRecord(headOp)) {
        findings.push({
          direction: "backward",
          rule: "removed-operation",
          location: opLabel,
          searchKey: routePath,
          message: `Removed operation ${opLabel}.`,
          fix: "Keep the operation available for older clients until deprecation completes.",
        });
        continue;
      }
      if (!isRecord(baseOp) && isRecord(headOp)) {
        findings.push({
          direction: "forward",
          rule: "added-operation",
          location: opLabel,
          searchKey: routePath,
          message: `Added operation ${opLabel}.`,
          fix: "Deploy the server before clients invoke the new operation.",
        });
        continue;
      }
      if (!isRecord(baseOp) || !isRecord(headOp)) continue;

      const baseParamInfo = collectParameters(baseDoc, basePath, baseOp);
      const headParamInfo = collectParameters(headDoc, headPath, headOp);
      const baseUnresolved = new Map(
        baseParamInfo.unresolved.map((item) => [stableSerialize(item.raw), item.ref]),
      );
      const headUnresolved = new Map(
        headParamInfo.unresolved.map((item) => [stableSerialize(item.raw), item.ref]),
      );
      for (const key of new Set([...baseUnresolved.keys(), ...headUnresolved.keys()])) {
        const before = baseUnresolved.get(key);
        const after = headUnresolved.get(key);
        if (before !== after)
          reportUnresolved(findings, `${opLabel} parameters`, routePath, after ?? before!);
      }
      const baseParams = baseParamInfo.params;
      const headParams = headParamInfo.params;
      for (const key of [...new Set([...baseParams.keys(), ...headParams.keys()])].toSorted()) {
        const before = baseParams.get(key);
        const after = headParams.get(key);
        if (!before && after) {
          if (after.required) {
            findings.push({
              direction: "backward",
              rule: "added-required-param",
              location: `${opLabel} param(${key})`,
              searchKey: after.name,
              message: `Operation ${opLabel} added required ${after.location} parameter ${JSON.stringify(after.name)}.`,
              fix: "Make the parameter optional with a server default for older clients.",
            });
          } else {
            findings.push({
              direction: "forward",
              rule: "added-request-param",
              location: `${opLabel} param(${key})`,
              searchKey: after.name,
              message: `Operation ${opLabel} added optional ${after.location} parameter ${JSON.stringify(after.name)}.`,
              fix: "Deploy the server before clients depend on the new parameter.",
            });
          }
          continue;
        }
        if (!before || !after) continue;
        if (!before.required && after.required) {
          findings.push({
            direction: "backward",
            rule: "param-became-required",
            location: `${opLabel} param(${key})`,
            searchKey: after.name,
            message: `Parameter ${JSON.stringify(after.name)} on ${opLabel} changed from optional to required.`,
            fix: "Keep the parameter optional and supply a fallback when older clients omit it.",
          });
        }
        if (before.schema || after.schema) {
          diffSchemas(baseDoc, headDoc, before.schema ?? {}, after.schema ?? {}, {
            mode: "request",
            location: `${opLabel} param(${key})`,
            searchKey: after.name,
            findings,
          });
        }
      }

      const baseBodyRaw = baseOp.requestBody;
      const headBodyRaw = headOp.requestBody;
      if (baseBodyRaw !== undefined && headBodyRaw === undefined) {
        findings.push({
          direction: "backward",
          rule: "removed-request-body",
          location: `${opLabel} requestBody`,
          searchKey: routePath,
          message: `Operation ${opLabel} removed its requestBody.`,
          fix: "Keep accepting the documented requestBody from older clients.",
        });
      } else if (!sameUnresolvedNode(baseDoc, headDoc, baseBodyRaw, headBodyRaw)) {
        const baseBodyNode = resolveNode(baseDoc, baseBodyRaw);
        const headBodyNode = resolveNode(headDoc, headBodyRaw);
        if (baseBodyNode.status === "unresolved" || headBodyNode.status === "unresolved") {
          reportUnresolved(
            findings,
            `${opLabel} requestBody`,
            routePath,
            headBodyNode.status === "unresolved"
              ? headBodyNode.ref
              : (baseBodyNode as { ref: string }).ref,
          );
        } else if (baseBodyNode.status === "missing" && headBodyNode.status === "resolved") {
          if (headBodyNode.value.required === true) {
            findings.push({
              direction: "backward",
              rule: "added-required-request-body",
              location: `${opLabel} requestBody`,
              searchKey: routePath,
              message: `Operation ${opLabel} added a required requestBody.`,
              fix: "Make the requestBody optional so older clients sending empty requests continue working.",
            });
          }
        } else if (baseBodyNode.status === "resolved" && headBodyNode.status === "resolved") {
          if (baseBodyNode.value.required !== true && headBodyNode.value.required === true) {
            findings.push({
              direction: "backward",
              rule: "request-body-became-required",
              location: `${opLabel} requestBody`,
              searchKey: routePath,
              message: `Operation ${opLabel} changed requestBody from optional to required.`,
              fix: "Keep requestBody optional for older clients.",
            });
          }
          diffMediaMaps(
            baseDoc,
            headDoc,
            extractMediaEntries(baseDoc, baseBodyNode.value),
            extractMediaEntries(headDoc, headBodyNode.value),
            "request",
            `${opLabel} requestBody`,
            routePath,
            findings,
          );
        }
      }

      const baseResponses = isRecord(baseOp.responses) ? baseOp.responses : {};
      const headResponses = isRecord(headOp.responses) ? headOp.responses : {};
      for (const status of successStatuses(baseResponses, headResponses)) {
        const baseResRaw = successResponse(baseResponses, status);
        const headResRaw = successResponse(headResponses, status);
        const resLabel = `${opLabel} response(${status})`;
        if (baseResRaw === undefined) {
          const node = resolveNode(headDoc, headResRaw);
          if (node.status === "unresolved")
            reportUnresolved(findings, resLabel, routePath, node.ref);
          continue;
        }
        if (headResRaw === undefined) {
          findings.push({
            direction: "backward",
            rule: "removed-response-status",
            location: resLabel,
            searchKey: routePath,
            message: `Operation ${opLabel} removed success response status ${status}.`,
            fix: "Keep returning the documented success status code for existing callers.",
          });
          continue;
        }
        if (sameUnresolvedNode(baseDoc, headDoc, baseResRaw, headResRaw)) continue;
        const baseResNode = resolveNode(baseDoc, baseResRaw);
        const headResNode = resolveNode(headDoc, headResRaw);
        if (baseResNode.status === "unresolved" || headResNode.status === "unresolved") {
          reportUnresolved(
            findings,
            resLabel,
            routePath,
            headResNode.status === "unresolved"
              ? headResNode.ref
              : (baseResNode as { ref: string }).ref,
          );
          continue;
        }
        if (baseResNode.status !== "resolved" || headResNode.status !== "resolved") continue;
        diffMediaMaps(
          baseDoc,
          headDoc,
          extractMediaEntries(baseDoc, baseResNode.value),
          extractMediaEntries(headDoc, headResNode.value),
          "response",
          resLabel,
          routePath,
          findings,
        );
      }
    }
  }

  findings.push(...scanOpenEnumFields(headDoc, openEnumFields));
  return findings;
}

export function findOpenApiLine(source: string, key: string): number {
  const jsonNeedle = JSON.stringify(key);
  const yamlNeedle = `${key}:`;
  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (line.includes(jsonNeedle) || line.trimStart().startsWith(yamlNeedle)) return i + 1;
  }
  return 1;
}
