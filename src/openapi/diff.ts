import { parse as parseYaml } from "yaml";
import { EnvironmentError } from "../cli/git.ts";
import { matchesFieldPattern } from "./config.ts";

type FindingDirection = "backward" | "forward" | "open-enum";

export interface OpenApiFinding {
  direction: FindingDirection;
  rule: string;
  location: string;
  searchKey: string;
  message: string;
  fix: string;
}

export interface OpenApiDocument {
  openapi: string;
  paths: Record<string, Record<string, unknown>>;
  components?: Record<string, unknown> | undefined;
}

interface ParameterSpec {
  name: string;
  location: string;
  required: boolean;
  schema: Record<string, unknown> | undefined;
}

interface NormalizedSchema {
  types: string[];
  nullable: boolean;
  enumValues: string[] | undefined;
  properties: Map<string, Record<string, unknown>>;
  required: Set<string>;
  items: Record<string, unknown> | undefined;
  additionalProperties: boolean | Record<string, unknown> | undefined;
  minLength: number | undefined;
  maxLength: number | undefined;
  minimum: number | undefined;
  maximum: number | undefined;
}

const HTTP_METHODS = ["get", "post", "put", "patch", "delete", "head", "options", "trace"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseOpenApiDocument(source: string, label: string): OpenApiDocument {
  let parsed: unknown;
  try {
    parsed = label.toLowerCase().endsWith(".json")
      ? JSON.parse(source)
      : parseYaml(source, { strict: true, uniqueKeys: true });
  } catch (error) {
    const detail = error instanceof Error ? error.message.split("\n")[0] : String(error);
    throw new EnvironmentError(`invalid OpenAPI document ${JSON.stringify(label)}: ${detail}`);
  }
  if (!isRecord(parsed) || typeof parsed.openapi !== "string" || !parsed.openapi.startsWith("3.")) {
    throw new EnvironmentError(
      `unsupported OpenAPI document ${JSON.stringify(label)}: expected an OpenAPI 3.x object`,
    );
  }
  const paths = isRecord(parsed.paths)
    ? (parsed.paths as Record<string, Record<string, unknown>>)
    : {};
  return {
    openapi: parsed.openapi,
    paths,
    components: isRecord(parsed.components) ? parsed.components : undefined,
  };
}

function resolvePointer(root: Record<string, unknown>, ref: string): unknown {
  if (!ref.startsWith("#/")) return undefined;
  let current: unknown = root;
  for (const segment of ref.slice(2).split("/")) {
    if (!isRecord(current)) return undefined;
    const key = segment.replaceAll("~1", "/").replaceAll("~0", "~");
    current = current[key];
  }
  return current;
}

function deref(
  doc: OpenApiDocument,
  value: unknown,
  seen: Set<string> = new Set(),
): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.$ref !== "string") return value;
  const ref = value.$ref;
  if (seen.has(ref)) return undefined;
  const target = resolvePointer(doc as unknown as Record<string, unknown>, ref);
  if (!isRecord(target)) return undefined;
  const nextSeen = new Set(seen);
  nextSeen.add(ref);
  return deref(doc, target, nextSeen);
}

function collectTypes(raw: Record<string, unknown>): { types: string[]; nullable: boolean } {
  let nullable = raw.nullable === true;
  const types: string[] = [];
  if (typeof raw.type === "string") {
    if (raw.type === "null") nullable = true;
    else types.push(raw.type);
  } else if (Array.isArray(raw.type)) {
    for (const item of raw.type) {
      if (item === "null") nullable = true;
      else if (typeof item === "string") types.push(item);
    }
  }
  return { types: [...new Set(types)].toSorted(), nullable };
}

function enumStrings(raw: Record<string, unknown>): string[] | undefined {
  if (!Array.isArray(raw.enum)) return undefined;
  return raw.enum.map((item) => JSON.stringify(item)).toSorted();
}

function normalizeSchema(
  doc: OpenApiDocument,
  input: unknown,
  seenRefs: Set<string> = new Set(),
): NormalizedSchema {
  const raw = deref(doc, input, seenRefs);
  const empty: NormalizedSchema = {
    types: [],
    nullable: false,
    enumValues: undefined,
    properties: new Map(),
    required: new Set(),
    items: undefined,
    additionalProperties: undefined,
    minLength: undefined,
    maxLength: undefined,
    minimum: undefined,
    maximum: undefined,
  };
  if (!raw) return empty;
  const { types, nullable } = collectTypes(raw);
  const result: NormalizedSchema = {
    ...empty,
    types,
    nullable,
    enumValues: enumStrings(raw),
    items: isRecord(raw.items) ? raw.items : undefined,
    additionalProperties:
      typeof raw.additionalProperties === "boolean" || isRecord(raw.additionalProperties)
        ? raw.additionalProperties
        : undefined,
    minLength: typeof raw.minLength === "number" ? raw.minLength : undefined,
    maxLength: typeof raw.maxLength === "number" ? raw.maxLength : undefined,
    minimum: typeof raw.minimum === "number" ? raw.minimum : undefined,
    maximum: typeof raw.maximum === "number" ? raw.maximum : undefined,
  };
  if (isRecord(raw.properties)) {
    for (const [name, prop] of Object.entries(raw.properties)) {
      if (isRecord(prop)) result.properties.set(name, prop);
    }
  }
  if (Array.isArray(raw.required)) {
    for (const name of raw.required) {
      if (typeof name === "string") result.required.add(name);
    }
  }
  if (Array.isArray(raw.allOf)) {
    for (const branch of raw.allOf) {
      const merged = normalizeSchema(doc, branch, seenRefs);
      for (const type of merged.types) {
        if (!result.types.includes(type)) result.types.push(type);
      }
      result.types = result.types.toSorted();
      if (merged.nullable) result.nullable = true;
      for (const [name, prop] of merged.properties) {
        if (!result.properties.has(name)) result.properties.set(name, prop);
      }
      for (const name of merged.required) result.required.add(name);
      if (!result.enumValues && merged.enumValues) result.enumValues = merged.enumValues;
      if (!result.items && merged.items) result.items = merged.items;
    }
  }
  return result;
}

function isCompatibleType(baseType: string, headTypes: string[]): boolean {
  if (headTypes.includes(baseType)) return true;
  return baseType === "integer" && headTypes.includes("number");
}

function collectParameters(
  doc: OpenApiDocument,
  pathItem: Record<string, unknown>,
  operation: Record<string, unknown>,
): Map<string, ParameterSpec> {
  const result = new Map<string, ParameterSpec>();
  const addList = (list: unknown): void => {
    if (!Array.isArray(list)) return;
    for (const raw of list) {
      const param = deref(doc, raw);
      if (!param || typeof param.name !== "string" || typeof param.in !== "string") continue;
      const key = `${param.in}:${param.name}`;
      result.set(key, {
        name: param.name,
        location: param.in,
        required: param.required === true || param.in === "path",
        schema: isRecord(param.schema) ? param.schema : undefined,
      });
    }
  };
  addList(pathItem.parameters);
  addList(operation.parameters);
  return result;
}

function extractMediaSchemas(
  doc: OpenApiDocument,
  container: Record<string, unknown> | undefined,
): Map<string, Record<string, unknown>> {
  const map = new Map<string, Record<string, unknown>>();
  if (!container || !isRecord(container.content)) return map;
  for (const [mediaType, rawMedia] of Object.entries(container.content)) {
    const media = deref(doc, rawMedia);
    if (media && isRecord(media.schema)) map.set(mediaType, media.schema);
  }
  return map;
}

function diffSchemas(
  baseDoc: OpenApiDocument,
  headDoc: OpenApiDocument,
  baseRaw: unknown,
  headRaw: unknown,
  context: {
    mode: "request" | "response";
    location: string;
    searchKey: string;
    findings: OpenApiFinding[];
    depth: number;
  },
): void {
  if (context.depth > 12) return;
  const base = normalizeSchema(baseDoc, baseRaw);
  const head = normalizeSchema(headDoc, headRaw);
  const { mode, location, searchKey, findings } = context;

  if (base.types.length > 0 && head.types.length > 0) {
    if (mode === "request") {
      const dropped = base.types.filter((t) => !isCompatibleType(t, head.types));
      if (dropped.length > 0) {
        findings.push({
          direction: "backward",
          rule: "incompatible-request-type",
          location,
          searchKey,
          message: `Request schema at ${location} dropped accepted type(s) ${dropped.join(", ")} (now ${head.types.join(" | ")}).`,
          fix: "Accept both the previous and new request types, or introduce a new optional field.",
        });
      }
      if (base.nullable && !head.nullable) {
        findings.push({
          direction: "backward",
          rule: "request-became-non-nullable",
          location,
          searchKey,
          message: `Request schema at ${location} changed from nullable to non-nullable.`,
          fix: "Continue accepting null from older clients, or default null values on the server.",
        });
      }
    } else {
      const addedTypes = head.types.filter((t) => !isCompatibleType(t, base.types));
      if (addedTypes.length > 0) {
        findings.push({
          direction: "backward",
          rule: "incompatible-response-type",
          location,
          searchKey,
          message: `Response schema at ${location} changed type from ${base.types.join(" | ")} to ${head.types.join(" | ")}.`,
          fix: "Keep the existing response type for older clients, or add a new response field.",
        });
      }
      if (!base.nullable && head.nullable) {
        findings.push({
          direction: "backward",
          rule: "response-became-nullable",
          location,
          searchKey,
          message: `Response schema at ${location} changed from non-nullable to nullable.`,
          fix: "Keep returning a non-null value for older clients, or add a new optional field.",
        });
      }
    }
  }

  if (base.enumValues && head.enumValues) {
    const baseSet = new Set(base.enumValues);
    const headSet = new Set(head.enumValues);
    const removed = base.enumValues.filter((value) => !headSet.has(value));
    const added = head.enumValues.filter((value) => !baseSet.has(value));
    if (mode === "request") {
      if (removed.length > 0) {
        findings.push({
          direction: "backward",
          rule: "removed-request-enum",
          location,
          searchKey,
          message: `Request enum at ${location} removed value(s) ${removed.join(", ")}.`,
          fix: "Keep accepting legacy enum values from older clients until they are retired.",
        });
      }
      if (added.length > 0) {
        findings.push({
          direction: "forward",
          rule: "added-request-enum",
          location,
          searchKey,
          message: `Request enum at ${location} added value(s) ${added.join(", ")}.`,
          fix: "Deploy the server before clients send new enum values, and ensure rollback tolerance.",
        });
      }
    } else if (added.length > 0) {
      findings.push({
        direction: "forward",
        rule: "added-response-enum",
        location,
        searchKey,
        message: `Response enum at ${location} added value(s) ${added.join(", ")}.`,
        fix: "Verify existing clients handle unknown enum values without throwing.",
      });
    }
  } else if (mode === "request" && !base.enumValues && head.enumValues) {
    findings.push({
      direction: "backward",
      rule: "narrowed-request-to-enum",
      location,
      searchKey,
      message: `Request schema at ${location} narrowed an open field into a closed enum (${head.enumValues.join(", ")}).`,
      fix: "Keep request validation tolerant or use format checks instead of a closed enum.",
    });
  }

  if (mode === "request") {
    if (
      base.minLength !== undefined &&
      head.minLength !== undefined &&
      head.minLength > base.minLength
    ) {
      findings.push({
        direction: "backward",
        rule: "tightened-request-constraint",
        location,
        searchKey,
        message: `Request schema at ${location} raised minLength from ${base.minLength} to ${head.minLength}.`,
        fix: "Keep the previous minLength so older clients remain accepted.",
      });
    }
    if (
      base.maxLength !== undefined &&
      head.maxLength !== undefined &&
      head.maxLength < base.maxLength
    ) {
      findings.push({
        direction: "backward",
        rule: "tightened-request-constraint",
        location,
        searchKey,
        message: `Request schema at ${location} lowered maxLength from ${base.maxLength} to ${head.maxLength}.`,
        fix: "Keep the previous maxLength so older clients remain accepted.",
      });
    }
    if (base.minimum !== undefined && head.minimum !== undefined && head.minimum > base.minimum) {
      findings.push({
        direction: "backward",
        rule: "tightened-request-constraint",
        location,
        searchKey,
        message: `Request schema at ${location} raised minimum from ${base.minimum} to ${head.minimum}.`,
        fix: "Keep the previous minimum so older clients remain accepted.",
      });
    }
    if (base.maximum !== undefined && head.maximum !== undefined && head.maximum < base.maximum) {
      findings.push({
        direction: "backward",
        rule: "tightened-request-constraint",
        location,
        searchKey,
        message: `Request schema at ${location} lowered maximum from ${base.maximum} to ${head.maximum}.`,
        fix: "Keep the previous maximum so older clients remain accepted.",
      });
    }
    if (base.additionalProperties !== false && head.additionalProperties === false) {
      findings.push({
        direction: "backward",
        rule: "tightened-request-constraint",
        location,
        searchKey,
        message: `Request schema at ${location} disallowed additionalProperties.`,
        fix: "Ignore unknown request fields instead of rejecting payloads from other client versions.",
      });
    }
  }

  for (const name of [
    ...new Set([...base.properties.keys(), ...head.properties.keys()]),
  ].toSorted()) {
    const baseProp = base.properties.get(name);
    const headProp = head.properties.get(name);
    const propLocation = `${location}.${name}`;
    if (!baseProp && headProp) {
      if (mode === "request" && head.required.has(name)) {
        findings.push({
          direction: "backward",
          rule: "added-required-request-property",
          location: propLocation,
          searchKey: name,
          message: `Request object at ${location} added required property ${JSON.stringify(name)}.`,
          fix: "Make the new request property optional with a server-side default for older clients.",
        });
      }
      continue;
    }
    if (baseProp && !headProp) {
      if (mode === "response") {
        findings.push({
          direction: "backward",
          rule: "removed-response-property",
          location: propLocation,
          searchKey: name,
          message: `Response object at ${location} removed property ${JSON.stringify(name)}.`,
          fix: "Keep returning the property until older clients no longer read it.",
        });
      }
      continue;
    }
    if (!baseProp || !headProp) continue;
    if (mode === "request" && !base.required.has(name) && head.required.has(name)) {
      findings.push({
        direction: "backward",
        rule: "request-property-became-required",
        location: propLocation,
        searchKey: name,
        message: `Request property ${propLocation} changed from optional to required.`,
        fix: "Keep the property optional and apply a server default when omitted by older clients.",
      });
    }
    if (mode === "response" && base.required.has(name) && !head.required.has(name)) {
      findings.push({
        direction: "backward",
        rule: "response-property-became-optional",
        location: propLocation,
        searchKey: name,
        message: `Response property ${propLocation} changed from required to optional.`,
        fix: "Continue populating the response property for older clients.",
      });
    }
    diffSchemas(baseDoc, headDoc, baseProp, headProp, {
      mode,
      location: propLocation,
      searchKey: name,
      findings,
      depth: context.depth + 1,
    });
  }

  if (base.items && head.items) {
    diffSchemas(baseDoc, headDoc, base.items, head.items, {
      mode,
      location: `${location}[]`,
      searchKey,
      findings,
      depth: context.depth + 1,
    });
  }
}

export function scanOpenEnumFields(
  doc: OpenApiDocument,
  openEnumFields: readonly string[],
): OpenApiFinding[] {
  if (openEnumFields.length === 0) return [];
  const findings: OpenApiFinding[] = [];
  const inspectSchema = (
    raw: unknown,
    location: string,
    fieldName: string | undefined,
    depth: number,
  ): void => {
    if (depth > 12) return;
    const schema = normalizeSchema(doc, raw);
    if (fieldName && matchesFieldPattern(fieldName, openEnumFields) && schema.enumValues?.length) {
      findings.push({
        direction: "open-enum",
        rule: "closed-enum-on-open-field",
        location,
        searchKey: fieldName,
        message: `Non-core field ${JSON.stringify(fieldName)} at ${location} uses a closed enum (${schema.enumValues.join(", ")}).`,
        fix: "Use a tolerant string format check and log or ignore unknown values instead of rejecting them with 400.",
      });
    }
    for (const name of [...schema.properties.keys()].toSorted()) {
      inspectSchema(schema.properties.get(name), `${location}.${name}`, name, depth + 1);
    }
    if (schema.items) inspectSchema(schema.items, `${location}[]`, undefined, depth + 1);
  };

  for (const routePath of Object.keys(doc.paths).toSorted()) {
    const pathItem = doc.paths[routePath];
    if (!isRecord(pathItem)) continue;
    for (const method of HTTP_METHODS) {
      const op = pathItem[method];
      if (!isRecord(op)) continue;
      const opLabel = `${method.toUpperCase()} ${routePath}`;
      for (const param of collectParameters(doc, pathItem, op).values()) {
        if (!param.schema) continue;
        inspectSchema(
          param.schema,
          `${opLabel} param(${param.location}:${param.name})`,
          param.name,
          0,
        );
      }
      const reqBody = deref(doc, op.requestBody);
      for (const [mediaType, schema] of extractMediaSchemas(doc, reqBody)) {
        inspectSchema(schema, `${opLabel} requestBody(${mediaType})`, undefined, 0);
      }
    }
  }
  return findings;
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
    const basePath = baseDoc.paths[routePath];
    const headPath = headDoc.paths[routePath];
    if (basePath && !headPath) {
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
    if (!basePath && headPath) {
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
    if (!isRecord(basePath) || !isRecord(headPath)) continue;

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

      const baseParams = collectParameters(baseDoc, basePath, baseOp);
      const headParams = collectParameters(headDoc, headPath, headOp);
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
        if (before.schema && after.schema) {
          diffSchemas(baseDoc, headDoc, before.schema, after.schema, {
            mode: "request",
            location: `${opLabel} param(${key})`,
            searchKey: after.name,
            findings,
            depth: 0,
          });
        }
      }

      const baseBody = deref(baseDoc, baseOp.requestBody);
      const headBody = deref(headDoc, headOp.requestBody);
      if (!baseBody && headBody && headBody.required === true) {
        findings.push({
          direction: "backward",
          rule: "added-required-request-body",
          location: `${opLabel} requestBody`,
          searchKey: routePath,
          message: `Operation ${opLabel} added a required requestBody.`,
          fix: "Make the requestBody optional so older clients sending empty requests continue working.",
        });
      } else if (baseBody && headBody) {
        if (baseBody.required !== true && headBody.required === true) {
          findings.push({
            direction: "backward",
            rule: "request-body-became-required",
            location: `${opLabel} requestBody`,
            searchKey: routePath,
            message: `Operation ${opLabel} changed requestBody from optional to required.`,
            fix: "Keep requestBody optional for older clients.",
          });
        }
        const baseMedia = extractMediaSchemas(baseDoc, baseBody);
        const headMedia = extractMediaSchemas(headDoc, headBody);
        for (const mediaType of [...baseMedia.keys()].toSorted()) {
          const headSchema = headMedia.get(mediaType);
          if (!headSchema) {
            findings.push({
              direction: "backward",
              rule: "removed-request-media-type",
              location: `${opLabel} requestBody(${mediaType})`,
              searchKey: routePath,
              message: `Operation ${opLabel} removed accepted request content type ${JSON.stringify(mediaType)}.`,
              fix: "Keep accepting the existing request content type for older clients.",
            });
            continue;
          }
          diffSchemas(baseDoc, headDoc, baseMedia.get(mediaType), headSchema, {
            mode: "request",
            location: `${opLabel} requestBody(${mediaType})`,
            searchKey: routePath,
            findings,
            depth: 0,
          });
        }
      }

      const baseResponses = isRecord(baseOp.responses) ? baseOp.responses : {};
      const headResponses = isRecord(headOp.responses) ? headOp.responses : {};
      for (const status of Object.keys(baseResponses).toSorted()) {
        if (!/^2\d\d$/.test(status)) continue;
        const baseRes = deref(baseDoc, baseResponses[status]);
        const headRes = deref(headDoc, headResponses[status]);
        if (!headRes) {
          findings.push({
            direction: "backward",
            rule: "removed-response-status",
            location: `${opLabel} response(${status})`,
            searchKey: routePath,
            message: `Operation ${opLabel} removed success response status ${status}.`,
            fix: "Keep returning the documented success status code for existing callers.",
          });
          continue;
        }
        const baseMedia = extractMediaSchemas(baseDoc, baseRes);
        const headMedia = extractMediaSchemas(headDoc, headRes);
        for (const mediaType of [...baseMedia.keys()].toSorted()) {
          const headSchema = headMedia.get(mediaType);
          if (!headSchema) {
            findings.push({
              direction: "backward",
              rule: "removed-response-media-type",
              location: `${opLabel} response(${status}:${mediaType})`,
              searchKey: routePath,
              message: `Operation ${opLabel} removed response content type ${JSON.stringify(mediaType)} on status ${status}.`,
              fix: "Preserve the existing response content type for older clients.",
            });
            continue;
          }
          diffSchemas(baseDoc, headDoc, baseMedia.get(mediaType), headSchema, {
            mode: "response",
            location: `${opLabel} response(${status}:${mediaType})`,
            searchKey: routePath,
            findings,
            depth: 0,
          });
        }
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
