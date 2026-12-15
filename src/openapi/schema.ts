import { parse as parseYaml } from "yaml";
import { EnvironmentError } from "../cli/git.ts";

export interface OpenApiDocument {
  openapi: string;
  paths: Record<string, Record<string, unknown>>;
  components?: Record<string, unknown> | undefined;
}

export type ResolvedNode =
  | { status: "missing" }
  | {
      status: "resolved";
      value: Record<string, unknown>;
      seenRefs: Set<string>;
      siblings?: Record<string, unknown> | undefined;
    }
  | {
      status: "unresolved";
      ref: string;
      raw: Record<string, unknown>;
    }
  | {
      status: "cycle";
      ref: string;
      seenRefs: Set<string>;
    };

export interface NormalizedSchema {
  types: string[] | undefined;
  enumValues: string[] | undefined;
  properties: Map<string, Record<string, unknown>>;
  required: Set<string>;
  items: Record<string, unknown> | undefined;
  additionalProperties: boolean | Record<string, unknown> | undefined;
  minLength: number | undefined;
  maxLength: number | undefined;
  minimum: number | undefined;
  maximum: number | undefined;
  exclusiveMinimum: number | undefined;
  exclusiveMaximum: number | undefined;
  minItems: number | undefined;
  maxItems: number | undefined;
  patterns: string[];
  unionKind: "oneOf" | "anyOf" | undefined;
  unionBranches: Record<string, unknown>[] | undefined;
  unresolvedRefs: string[];
  unsupportedKeywords: string[];
  cycleRefs: string[];
  seenRefs: Set<string>;
}

const UNSUPPORTED_SCHEMA_KEYWORDS = ["not", "if", "then", "else", "dependentSchemas"] as const;

export function isRecord(value: unknown): value is Record<string, unknown> {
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

function resolveLocalPointer(root: OpenApiDocument, ref: string): unknown {
  if (!ref.startsWith("#/")) return undefined;
  let current: unknown = root;
  for (const segment of ref.slice(2).split("/")) {
    if (!isRecord(current)) return undefined;
    const key = segment.replaceAll("~1", "/").replaceAll("~0", "~");
    current = current[key];
  }
  return current;
}

const ANNOTATIONS = new Set([
  "description",
  "title",
  "summary",
  "example",
  "examples",
  "deprecated",
]);
const SCHEMA_MAPS = new Set([
  "properties",
  "patternProperties",
  "dependentSchemas",
  "dependencies",
  "$defs",
  "definitions",
]);
const SUBSCHEMAS = new Set([
  "items",
  "additionalItems",
  "allOf",
  "prefixItems",
  "contains",
  "additionalProperties",
  "propertyNames",
  "unevaluatedProperties",
  "unevaluatedItems",
  "not",
  "if",
  "then",
  "else",
  "contentSchema",
]);

type Position = "schema" | "map" | "union" | "unknown" | "literal";

// Positions govern annotation removal and branch ordering. Even unknown
// dialect containers are traversed for references, except for literal data.
function childPosition(parent: Position, key: string): Position {
  if (parent === "literal") return "literal";
  if (parent === "map") return "schema";
  if (parent !== "schema") return "unknown";
  if (key === "enum" || key === "const" || key === "default") return "literal";
  if (SCHEMA_MAPS.has(key)) return "map";
  if (SUBSCHEMAS.has(key)) return "schema";
  if (key === "oneOf" || key === "anyOf") return "union";
  return "unknown";
}

function serialize(
  value: unknown,
  position: Position,
  pointers: Set<string>,
  active: Map<object, number>,
): string {
  if (!Array.isArray(value) && !isRecord(value)) return JSON.stringify(value);

  // YAML aliases can point to ancestors. An unquoted back-reference cannot
  // collide with a JSON value. Only the active path matters for shared nodes.
  const ancestor = active.get(value);
  if (ancestor !== undefined) return `@${ancestor}`;
  active.set(value, active.size);
  try {
    if (Array.isArray(value)) {
      const item = position === "union" ? "schema" : position;
      const children = value.map((child) => serialize(child, item, pointers, active));
      return `[${(position === "union" ? children.toSorted() : children).join(",")}]`;
    }

    const entries: string[] = [];
    for (const key of Object.keys(value).toSorted()) {
      if (position === "schema" && ANNOTATIONS.has(key)) continue;
      const child = value[key];
      if (
        position !== "literal" &&
        key === "$ref" &&
        typeof child === "string" &&
        child.startsWith("#/")
      ) {
        pointers.add(child);
      }
      const shape = serialize(child, childPosition(position, key), pointers, active);
      entries.push(`${JSON.stringify(key)}:${shape}`);
    }
    return `{${entries.join(",")}}`;
  } finally {
    active.delete(value);
  }
}

export function stableSerialize(value: unknown): string {
  return serialize(value, "literal", new Set(), new Map());
}

/** Equal pointers only prove equality if all reachable local targets are also equal. */
export function sameSchemaGraph(
  baseDoc: OpenApiDocument,
  headDoc: OpenApiDocument,
  before: unknown,
  after: unknown,
): boolean {
  const pointers = new Set<string>();
  const shape = (node: unknown) => serialize(node, "schema", pointers, new Map());
  if (shape(before) !== shape(after)) return false;
  // Iteration visits newly discovered pointers once, including in recursive schemas.
  for (const ref of pointers) {
    if (shape(resolveLocalPointer(baseDoc, ref)) !== shape(resolveLocalPointer(headDoc, ref)))
      return false;
  }
  return true;
}

function extractSiblings(
  doc: OpenApiDocument,
  raw: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (doc.openapi.startsWith("3.0.")) return undefined;
  const entries = Object.entries(raw).filter(([key]) => key !== "$ref");
  if (entries.length === 0) return undefined;
  return Object.fromEntries(entries);
}

export function resolveNode(
  doc: OpenApiDocument,
  input: unknown,
  seenRefs: ReadonlySet<string> = new Set(),
): ResolvedNode {
  if (!isRecord(input)) return { status: "missing" };
  if (typeof input.$ref !== "string") {
    return { status: "resolved", value: input, seenRefs: new Set(seenRefs) };
  }
  const ref = input.$ref;
  if (seenRefs.has(ref)) {
    return { status: "cycle", ref, seenRefs: new Set(seenRefs) };
  }
  const target = resolveLocalPointer(doc, ref);
  if (!isRecord(target)) {
    return { status: "unresolved", ref, raw: input };
  }
  const nextSeen = new Set(seenRefs);
  nextSeen.add(ref);
  const siblings = extractSiblings(doc, input);
  const resolved = resolveNode(doc, target, nextSeen);
  if (resolved.status === "resolved") {
    if (!siblings) return resolved;
    const mergedSiblings = resolved.siblings ? { allOf: [resolved.siblings, siblings] } : siblings;
    return {
      status: "resolved",
      value: resolved.value,
      seenRefs: resolved.seenRefs,
      siblings: mergedSiblings,
    };
  }
  if (resolved.status === "unresolved") {
    return { status: "unresolved", ref: resolved.ref, raw: input };
  }
  return resolved;
}

function collectTypes(raw: Record<string, unknown>): string[] | undefined {
  const hasType = raw.type !== undefined;
  const nullable = raw.nullable === true;
  if (!hasType) return undefined;
  const types: string[] = [];
  if (typeof raw.type === "string") types.push(raw.type);
  else if (Array.isArray(raw.type)) {
    for (const item of raw.type) {
      if (typeof item === "string") types.push(item);
    }
  }
  if (nullable && !types.includes("null")) types.push("null");
  return types.length > 0 ? [...new Set(types)].toSorted() : undefined;
}

function intersectTypes(
  left: string[] | undefined,
  right: string[] | undefined,
): string[] | undefined {
  if (left === undefined) return right;
  if (right === undefined) return left;
  const out = new Set<string>();
  for (const a of left) {
    if (right.includes(a)) out.add(a);
    else if (a === "integer" && right.includes("number")) out.add("integer");
  }
  for (const b of right) {
    if (b === "integer" && left.includes("number")) out.add("integer");
  }
  return [...out].toSorted();
}

function enumStrings(raw: Record<string, unknown>): string[] | undefined {
  if (!Array.isArray(raw.enum)) return undefined;
  return [...new Set(raw.enum.map((item) => stableSerialize(item)))].toSorted();
}

function maxDefined(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.max(a, b);
}

function minDefined(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.min(a, b);
}

function emptySchema(seenRefs: Set<string>): NormalizedSchema {
  return {
    types: undefined,
    enumValues: undefined,
    properties: new Map(),
    required: new Set(),
    items: undefined,
    additionalProperties: undefined,
    minLength: undefined,
    maxLength: undefined,
    minimum: undefined,
    maximum: undefined,
    exclusiveMinimum: undefined,
    exclusiveMaximum: undefined,
    minItems: undefined,
    maxItems: undefined,
    patterns: [],
    unionKind: undefined,
    unionBranches: undefined,
    unresolvedRefs: [],
    unsupportedKeywords: [],
    cycleRefs: [],
    seenRefs,
  };
}

type SchemaNode = Record<string, unknown>;

// Re-normalizing a recursive property or item must preserve the identity of
// the intersection so the ancestor pair check can recognize it.
const intersections = new WeakMap<SchemaNode, WeakMap<SchemaNode, SchemaNode>>();

function intersectNodes(left: SchemaNode, right: SchemaNode): SchemaNode {
  let byRight = intersections.get(left);
  if (!byRight) {
    byRight = new WeakMap();
    intersections.set(left, byRight);
  }
  let node = byRight.get(right);
  if (!node) {
    node = { allOf: [left, right] };
    byRight.set(right, node);
  }
  return node;
}

function mergeNormalized(base: NormalizedSchema, extra: NormalizedSchema): NormalizedSchema {
  const properties = new Map(base.properties);
  for (const [name, prop] of extra.properties) {
    const existing = properties.get(name);
    properties.set(name, existing ? intersectNodes(existing, prop) : prop);
  }
  const required = new Set([...base.required, ...extra.required]);
  const enumValues =
    base.enumValues && extra.enumValues
      ? base.enumValues.filter((v) => extra.enumValues?.includes(v))
      : (base.enumValues ?? extra.enumValues);
  const patterns = [...new Set([...base.patterns, ...extra.patterns])].toSorted();
  const unresolvedRefs = [...new Set([...base.unresolvedRefs, ...extra.unresolvedRefs])].toSorted();
  const rawUnsupported = [...new Set([...base.unsupportedKeywords, ...extra.unsupportedKeywords])];
  const cycleRefs = [...new Set([...base.cycleRefs, ...extra.cycleRefs])].toSorted();

  let unionKind = base.unionKind ?? extra.unionKind;
  let unionBranches = base.unionBranches ?? extra.unionBranches;
  if (base.unionBranches && extra.unionBranches) {
    unionKind = undefined;
    unionBranches = undefined;
    if (!rawUnsupported.includes("composed-union")) rawUnsupported.push("composed-union");
  }
  const unsupportedKeywords = rawUnsupported.toSorted();

  const additionalProperties =
    base.additionalProperties === false || extra.additionalProperties === false
      ? false
      : (extra.additionalProperties ?? base.additionalProperties);

  return {
    types: intersectTypes(base.types, extra.types),
    enumValues,
    properties,
    required,
    items:
      base.items && extra.items
        ? intersectNodes(base.items, extra.items)
        : (base.items ?? extra.items),
    additionalProperties,
    minLength: maxDefined(base.minLength, extra.minLength),
    maxLength: minDefined(base.maxLength, extra.maxLength),
    minimum: maxDefined(base.minimum, extra.minimum),
    maximum: minDefined(base.maximum, extra.maximum),
    exclusiveMinimum: maxDefined(base.exclusiveMinimum, extra.exclusiveMinimum),
    exclusiveMaximum: minDefined(base.exclusiveMaximum, extra.exclusiveMaximum),
    minItems: maxDefined(base.minItems, extra.minItems),
    maxItems: minDefined(base.maxItems, extra.maxItems),
    patterns,
    unionKind,
    unionBranches,
    unresolvedRefs,
    unsupportedKeywords,
    cycleRefs,
    seenRefs: new Set([...base.seenRefs, ...extra.seenRefs]),
  };
}

function extractDirectSchema(
  doc: OpenApiDocument,
  raw: Record<string, unknown>,
  seenRefs: Set<string>,
): NormalizedSchema {
  let minimum = typeof raw.minimum === "number" ? raw.minimum : undefined;
  let maximum = typeof raw.maximum === "number" ? raw.maximum : undefined;
  let exclusiveMinimum =
    typeof raw.exclusiveMinimum === "number" ? raw.exclusiveMinimum : undefined;
  let exclusiveMaximum =
    typeof raw.exclusiveMaximum === "number" ? raw.exclusiveMaximum : undefined;
  if (raw.exclusiveMinimum === true && minimum !== undefined) {
    exclusiveMinimum = minimum;
    minimum = undefined;
  }
  if (raw.exclusiveMaximum === true && maximum !== undefined) {
    exclusiveMaximum = maximum;
    maximum = undefined;
  }

  const unsupported: string[] = [];
  for (const kw of UNSUPPORTED_SCHEMA_KEYWORDS) {
    if (raw[kw] !== undefined) unsupported.push(kw);
  }

  const oneOf = Array.isArray(raw.oneOf) ? raw.oneOf.filter(isRecord) : undefined;
  const anyOf = Array.isArray(raw.anyOf) ? raw.anyOf.filter(isRecord) : undefined;
  let unionKind: "oneOf" | "anyOf" | undefined;
  let unionBranches: Record<string, unknown>[] | undefined;
  if (oneOf && anyOf) {
    unsupported.push("oneOf+anyOf");
  } else if (oneOf && oneOf.length > 0) {
    unionKind = "oneOf";
    unionBranches = oneOf;
  } else if (anyOf && anyOf.length > 0) {
    unionKind = "anyOf";
    unionBranches = anyOf;
  }

  let result: NormalizedSchema = {
    ...emptySchema(seenRefs),
    types: collectTypes(raw),
    enumValues: enumStrings(raw),
    items: isRecord(raw.items) ? raw.items : undefined,
    additionalProperties:
      typeof raw.additionalProperties === "boolean" || isRecord(raw.additionalProperties)
        ? raw.additionalProperties
        : undefined,
    minLength: typeof raw.minLength === "number" ? raw.minLength : undefined,
    maxLength: typeof raw.maxLength === "number" ? raw.maxLength : undefined,
    minimum,
    maximum,
    exclusiveMinimum,
    exclusiveMaximum,
    minItems: typeof raw.minItems === "number" ? raw.minItems : undefined,
    maxItems: typeof raw.maxItems === "number" ? raw.maxItems : undefined,
    patterns: typeof raw.pattern === "string" ? [raw.pattern] : [],
    unionKind,
    unionBranches,
    unsupportedKeywords: unsupported.toSorted(),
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
      result = mergeNormalized(result, normalizeSchema(doc, branch, seenRefs));
    }
  }
  return result;
}

export function normalizeSchema(
  doc: OpenApiDocument,
  input: unknown,
  seenRefs: ReadonlySet<string> = new Set(),
): NormalizedSchema {
  const resolved = resolveNode(doc, input, seenRefs);
  if (resolved.status === "missing") return emptySchema(new Set(seenRefs));
  if (resolved.status === "cycle") {
    return { ...emptySchema(resolved.seenRefs), cycleRefs: [resolved.ref] };
  }
  if (resolved.status === "unresolved") {
    const out = emptySchema(new Set(seenRefs));
    out.unresolvedRefs = [resolved.ref];
    const siblings = extractSiblings(doc, resolved.raw);
    return siblings ? mergeNormalized(out, extractDirectSchema(doc, siblings, out.seenRefs)) : out;
  }
  const base = extractDirectSchema(doc, resolved.value, resolved.seenRefs);
  if (!resolved.siblings) return base;
  return mergeNormalized(base, extractDirectSchema(doc, resolved.siblings, base.seenRefs));
}

/** Include sibling constraints when a union replaces a plain schema or vice versa. */
export function normalizeUnionBranches(
  doc: OpenApiDocument,
  schema: NormalizedSchema,
  includeParent: boolean,
): NormalizedSchema[] {
  if (!schema.unionBranches) return [schema];
  const parent = { ...schema, unionKind: undefined, unionBranches: undefined };
  return schema.unionBranches.map((raw) => {
    const branch = normalizeSchema(doc, raw, schema.seenRefs);
    return includeParent ? mergeNormalized(parent, branch) : branch;
  });
}

export function isCompatibleType(baseType: string, headTypes: readonly string[]): boolean {
  if (headTypes.includes(baseType)) return true;
  return baseType === "integer" && headTypes.includes("number");
}

export function isScalarComparable(schema: NormalizedSchema): boolean {
  return (
    !schema.types?.includes("object") &&
    !schema.types?.includes("array") &&
    schema.required.size === 0 &&
    schema.additionalProperties === undefined &&
    schema.properties.size === 0 &&
    schema.items === undefined &&
    schema.unionBranches === undefined &&
    schema.unresolvedRefs.length === 0 &&
    schema.unsupportedKeywords.length === 0 &&
    schema.cycleRefs.length === 0
  );
}

/** True when every value accepted by `narrower` is also accepted by `wider` (for scalar branches). */
export function isScalarSubsumed(narrower: NormalizedSchema, wider: NormalizedSchema): boolean {
  if (!isScalarComparable(narrower) || !isScalarComparable(wider)) return false;
  if (wider.types !== undefined) {
    if (narrower.types === undefined) return false;
    if (narrower.types.some((t) => !isCompatibleType(t, wider.types!))) return false;
  }
  if (wider.enumValues !== undefined) {
    if (narrower.enumValues === undefined) return false;
    if (narrower.enumValues.some((v) => !wider.enumValues!.includes(v))) return false;
  }
  // An untyped branch can still accept arrays and constrain their length.
  if (narrower.types === undefined) {
    if ((narrower.minItems ?? 0) < (wider.minItems ?? 0)) return false;
    if ((narrower.maxItems ?? Infinity) > (wider.maxItems ?? Infinity)) return false;
  }
  if (wider.minLength !== undefined && (narrower.minLength ?? 0) < wider.minLength) return false;
  if (wider.maxLength !== undefined && (narrower.maxLength ?? Infinity) > wider.maxLength) {
    return false;
  }
  if (
    tighterNumericBound(narrower, wider, "minimum") ||
    tighterNumericBound(narrower, wider, "maximum")
  )
    return false;
  if (wider.patterns.some((p) => !narrower.patterns.includes(p))) return false;
  return true;
}

type Bound = "minimum" | "maximum";

function effectiveBound(
  schema: NormalizedSchema,
  key: Bound,
): { value: number; exclusive: boolean } {
  const lower = key === "minimum";
  const inclusive = schema[key] ?? (lower ? -Infinity : Infinity);
  const exclusive = lower ? schema.exclusiveMinimum : schema.exclusiveMaximum;
  if (exclusive !== undefined && (lower ? exclusive >= inclusive : exclusive <= inclusive)) {
    return { value: exclusive, exclusive: true };
  }
  return { value: inclusive, exclusive: false };
}

/** Compare the effective endpoint, including when the spelling switches between open and closed. */
export function tighterNumericBound(
  base: NormalizedSchema,
  head: NormalizedSchema,
  key: Bound,
): string | undefined {
  const before = effectiveBound(base, key);
  const after = effectiveBound(head, key);
  const tighter =
    before.value === after.value
      ? !before.exclusive && after.exclusive
      : key === "minimum"
        ? after.value > before.value
        : after.value < before.value;
  if (!tighter) return undefined;
  const name = after.exclusive
    ? key === "minimum"
      ? "exclusiveMinimum"
      : "exclusiveMaximum"
    : key;
  return `tightened ${name} to ${after.value}`;
}
