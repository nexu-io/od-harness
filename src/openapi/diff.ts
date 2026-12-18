import { isMap, isScalar, isSeq, LineCounter, parseDocument } from "yaml";
import { type OpenApiDocument, isRecord, resolveNode, stableSerialize } from "./schema.ts";
import {
  type OpenApiFinding as SchemaFinding,
  diffSchemas,
  inspectOpenEnumSchema,
  reportUnresolved,
  sameUnresolvedNode,
} from "./schema-diff.ts";

export { parseOpenApiDocument } from "./schema.ts";

// Record the winning (in, name) entry before discarding the other candidates.
interface ParameterSlot {
  scope: "path" | "operation";
  index: number;
}

interface FindingSource {
  routePath: string;
  method?: string;
  payload?: { kind: "requestBody" } | { kind: "responses"; status: string };
  mediaType?: string;
  field?: "required" | "schema";
  parameter?: ParameterSlot & { field: "required" | "name" | "schema" };
}

export interface OpenApiFinding extends SchemaFinding {
  source?: FindingSource;
}

// Nested schema checks emit their own findings. Keep the most specific
// enclosing source for each, independently of the human-readable labels.
function locateSince(findings: OpenApiFinding[], start: number, source: FindingSource): void {
  for (let i = start; i < findings.length; i++) findings[i]!.source ??= source;
}

interface ParameterSpec {
  slot: ParameterSlot;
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

function successResponseKey(responses: Record<string, unknown>, status: string): string {
  if (responses[status] != null) return status;
  return responses["2XX"] != null ? "2XX" : "2xx";
}

function collectParameters(
  doc: OpenApiDocument,
  pathItem: Record<string, unknown>,
  operation: Record<string, unknown>,
): { params: Map<string, ParameterSpec>; unresolved: { ref: string; raw: unknown }[] } {
  const params = new Map<string, ParameterSpec>();
  const unresolved: { ref: string; raw: unknown }[] = [];
  const addList = (list: unknown, scope: ParameterSlot["scope"]): void => {
    if (!Array.isArray(list)) return;
    for (const [index, raw] of list.entries()) {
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
        slot: { scope, index },
        name: param.name,
        location: param.in,
        required: param.required === true || param.in === "path",
        schema: isRecord(param.schema) ? param.schema : undefined,
      });
    }
  };
  addList(pathItem.parameters, "path");
  addList(operation.parameters, "operation");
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
        const start = findings.length;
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
        locateSince(findings, start, {
          routePath,
          method,
          parameter: { ...param.slot, field: "schema" },
        });
      }
      const reqNode = resolveNode(doc, op.requestBody);
      if (reqNode.status === "resolved") {
        for (const [mediaType, entry] of extractMediaEntries(doc, reqNode.value)) {
          if (entry.schema) {
            const start = findings.length;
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
            locateSince(findings, start, {
              routePath,
              method,
              payload: { kind: "requestBody" },
              mediaType,
              field: "schema",
            });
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
  owner: FindingSource,
  findings: OpenApiFinding[],
): void {
  const { routePath } = owner;
  for (const mediaType of [...baseMedia.keys()].toSorted()) {
    const start = findings.length;
    const source = { ...owner, mediaType };
    const before = baseMedia.get(mediaType)!;
    const after = headMedia.get(mediaType);
    const location = `${ownerLabel}(${mediaType})`;
    if (!after) {
      findings.push({
        direction: "backward",
        source,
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
        locateSince(findings, start, source);
      }
      continue;
    }
    if (before.schema && !after.schema) {
      if (mode === "response") {
        findings.push({
          direction: "backward",
          source,
          rule: "removed-response-schema",
          location,
          searchKey: routePath,
          message: `Removed response schema for ${location}.`,
          fix: "Keep documenting and returning the response schema for older clients.",
        });
      }
      continue;
    }
    if (after.schema && (before.schema || mode === "request")) {
      diffSchemas(baseDoc, headDoc, before.schema ?? {}, after.schema, {
        mode,
        location,
        searchKey: routePath,
        findings,
      });
      locateSince(findings, start, { ...source, field: "schema" });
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
        source: { routePath },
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
        source: { routePath },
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
      const start = findings.length;
      reportUnresolved(
        findings,
        routePath,
        routePath,
        headPathNode.status === "unresolved"
          ? headPathNode.ref
          : (basePathNode as { ref: string }).ref,
      );
      locateSince(findings, start, { routePath });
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
          source: { routePath, method },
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
          source: { routePath, method },
          location: opLabel,
          searchKey: routePath,
          message: `Added operation ${opLabel}.`,
          fix: "Deploy the server before clients invoke the new operation.",
        });
        continue;
      }
      if (!isRecord(baseOp) || !isRecord(headOp)) continue;

      const opStart = findings.length;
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
              source: { routePath, method, parameter: { ...after.slot, field: "required" } },
              location: `${opLabel} param(${key})`,
              searchKey: after.name,
              message: `Operation ${opLabel} added required ${after.location} parameter ${JSON.stringify(after.name)}.`,
              fix: "Make the parameter optional with a server default for older clients.",
            });
          } else {
            findings.push({
              direction: "forward",
              rule: "added-request-param",
              source: { routePath, method, parameter: { ...after.slot, field: "name" } },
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
            source: { routePath, method, parameter: { ...after.slot, field: "required" } },
            location: `${opLabel} param(${key})`,
            searchKey: after.name,
            message: `Parameter ${JSON.stringify(after.name)} on ${opLabel} changed from optional to required.`,
            fix: "Keep the parameter optional and supply a fallback when older clients omit it.",
          });
        }
        if (before.schema || after.schema) {
          const start = findings.length;
          diffSchemas(baseDoc, headDoc, before.schema ?? {}, after.schema ?? {}, {
            mode: "request",
            location: `${opLabel} param(${key})`,
            searchKey: after.name,
            findings,
          });
          locateSince(findings, start, {
            routePath,
            method,
            parameter: { ...after.slot, field: "schema" },
          });
        }
      }

      const bodyStart = findings.length;
      const bodySource: FindingSource = { routePath, method, payload: { kind: "requestBody" } };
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
              source: { ...bodySource, field: "required" },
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
              source: { ...bodySource, field: "required" },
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
            bodySource,
            findings,
          );
        }
      }

      locateSince(findings, bodyStart, bodySource);

      const baseResponses = isRecord(baseOp.responses) ? baseOp.responses : {};
      const headResponses = isRecord(headOp.responses) ? headOp.responses : {};
      for (const status of successStatuses(baseResponses, headResponses)) {
        const baseResRaw = baseResponses[successResponseKey(baseResponses, status)];
        const headStatus = successResponseKey(headResponses, status);
        const headResRaw = headResponses[headStatus];
        const responseSource: FindingSource = {
          routePath,
          method,
          payload: { kind: "responses", status: headStatus },
        };
        const responseStart = findings.length;
        const resLabel = `${opLabel} response(${status})`;
        if (baseResRaw === undefined) {
          const node = resolveNode(headDoc, headResRaw);
          if (node.status === "unresolved")
            reportUnresolved(findings, resLabel, routePath, node.ref);
          locateSince(findings, responseStart, responseSource);
          continue;
        }
        if (headResRaw === undefined) {
          findings.push({
            direction: "backward",
            source: responseSource,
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
          locateSince(findings, responseStart, responseSource);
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
          responseSource,
          findings,
        );
      }
      locateSince(findings, opStart, { routePath, method });
    }
  }

  findings.push(...scanOpenEnumFields(headDoc, openEnumFields));
  return findings;
}

// The semantic parser has already validated the document. Read positions only
// from the head syntax tree, without expanding YAML aliases or loading files.
export function yamlLineFinder(
  headSource: string,
): (finding: OpenApiFinding) => number | undefined {
  const lineCounter = new LineCounter();
  const root = parseDocument(headSource, { strict: true, uniqueKeys: true, lineCounter }).contents;
  type Field = { line: number; value: unknown };
  const index = new WeakMap<object, Map<string, Field>>();
  function field(node: unknown, name: string): Field | undefined {
    if (!isMap(node)) return undefined;
    let fields = index.get(node);
    if (!fields) {
      fields = new Map();
      for (const pair of node.items) {
        if (!isScalar(pair.key) || !pair.key.range) continue;
        const key = pair.key.value;
        if (typeof key !== "string" && typeof key !== "boolean" && !Number.isFinite(key)) continue;
        const { line } = lineCounter.linePos(pair.key.range[0]);
        fields.set(String(key), { line, value: pair.value });
      }
      index.set(node, fields);
    }
    return fields.get(name);
  }

  const version = field(root, "openapi")?.value;
  const includeSiblings = isScalar(version) && !String(version.value).startsWith("3.0.");

  function definition(node: unknown, siblings?: Set<unknown>): unknown {
    const seen = new Set<string>();
    while (isMap(node)) {
      const ref = field(node, "$ref");
      if (!ref) return node;
      if (includeSiblings) siblings?.add(node);
      const target = isScalar(ref.value) ? ref.value.value : undefined;
      if (typeof target !== "string" || !target.startsWith("#/") || seen.has(target)) return;
      seen.add(target);
      node = root;
      for (const segment of target.slice(2).split("/")) {
        node = field(node, segment.replaceAll("~1", "/").replaceAll("~0", "~"))?.value;
      }
    }
    return undefined;
  }

  // OpenAPI 3.1 intersects schema siblings with the referenced schema. Keep
  // both paths until a property or the offending keyword identifies its owner.
  function schemaNodes(fields: readonly Field[]): Set<unknown> {
    const nodes = new Set<unknown>();
    for (const entry of fields) {
      const target = definition(entry.value, nodes);
      if (target) nodes.add(target);
    }
    return nodes;
  }

  function schemaLine(schema: Field, finding: SchemaFinding): number {
    let line = schema.line;
    let candidates = [schema];
    for (const step of finding.schemaPath ?? []) {
      const matches: Field[] = [];
      const parents: Field[] = [];
      for (const node of schemaNodes(candidates)) {
        const child = field(node, step.key);
        if (!child) continue;
        parents.push(child);
        if (step.key === "properties") {
          const property = field(child.value, step.name);
          if (property) matches.push(property);
        } else if (step.key === "items") {
          matches.push(child);
        } else if (isSeq(child.value) && child.value.items.length === step.count) {
          // Normalization filters non-object branches, which can shift indices.
          const branch = child.value.items[step.index];
          if (isMap(branch) && branch.range) {
            matches.push({ line: lineCounter.linePos(branch.range[0]).line, value: branch });
          }
        }
      }
      if (matches.length === 0) return parents.length === 1 ? parents[0]!.line : line;
      if (matches.length === 1) line = matches[0]!.line;
      candidates = matches;
    }
    const keyword = finding.schemaKeyword;
    if (keyword && candidates.length > 1) {
      const owners = candidates.filter((candidate) =>
        [...schemaNodes([candidate])].some((node) => field(node, keyword)),
      );
      if (owners.length === 1) return owners[0]!.line;
    }
    return line;
  }

  function payloadLine(
    operation: unknown,
    source: FindingSource,
    finding: SchemaFinding,
  ): number | undefined {
    const payload = source.payload;
    if (!payload) return undefined;
    let current = field(operation, payload.kind);
    if (!current) return undefined;
    if (payload.kind === "responses") {
      const response = field(current.value, payload.status);
      if (!response) return current.line;
      current = response;
    }
    if (source.mediaType !== undefined) {
      const content = field(definition(current.value), "content");
      if (!content) return current.line;
      const media = field(content.value, source.mediaType);
      if (!media) return content.line;
      current = media;
    }
    if (!source.field) return current.line;
    const schema = field(definition(current.value), source.field);
    return schema ? schemaLine(schema, finding) : current.line;
  }

  const paths = field(root, "paths");
  return (finding) => {
    const { source } = finding;
    if (!source) return undefined;
    const route = field(paths?.value, source.routePath);
    if (!route || !source.method) return route?.line ?? paths?.line;
    const pathItem = definition(route.value);
    const operation = field(pathItem, source.method);
    const parent = operation?.line ?? route.line;
    const param = source.parameter;
    if (!param) return payloadLine(operation?.value, source, finding) ?? parent;
    const owner = param.scope === "path" ? pathItem : operation?.value;
    const list = field(owner, "parameters")?.value;
    if (!isSeq(list)) return parent;
    const item = definition(list.items[param.index]);
    return field(item, param.field)?.line ?? field(item, "name")?.line ?? parent;
  };
}

export function findJsonLine(source: string, key: string): number {
  const jsonNeedle = JSON.stringify(key);
  const yamlNeedle = `${key}:`;
  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (line.includes(jsonNeedle) || line.trimStart().startsWith(yamlNeedle)) return i + 1;
  }
  return 1;
}
