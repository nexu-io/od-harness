import { matchesFieldPattern } from "./config.ts";
import {
  type NormalizedSchema,
  type OpenApiDocument,
  isCompatibleType,
  isRecord,
  isScalarComparable,
  isScalarSubsumed,
  normalizeSchema,
  resolveNode,
  stableSerialize,
} from "./schema.ts";

type FindingDirection = "backward" | "forward" | "open-enum";

export interface OpenApiFinding {
  direction: FindingDirection;
  rule: string;
  location: string;
  searchKey: string;
  message: string;
  fix: string;
}

function unresolvedRefOf(doc: OpenApiDocument, raw: unknown): string | undefined {
  const node = resolveNode(doc, raw);
  return node.status === "unresolved" ? node.ref : undefined;
}

export function sameUnresolvedNode(
  baseDoc: OpenApiDocument,
  headDoc: OpenApiDocument,
  baseRaw: unknown,
  headRaw: unknown,
): boolean {
  const baseRef = unresolvedRefOf(baseDoc, baseRaw);
  const headRef = unresolvedRefOf(headDoc, headRaw);
  return (
    baseRef !== undefined &&
    baseRef === headRef &&
    stableSerialize(baseRaw) === stableSerialize(headRaw)
  );
}

export function reportUnresolved(
  findings: OpenApiFinding[],
  location: string,
  searchKey: string,
  ref: string,
): void {
  findings.push({
    direction: "backward",
    rule: "unresolved-ref",
    location,
    searchKey,
    message: `Cannot verify ${location} offline because reference ${JSON.stringify(ref)} could not be resolved locally.`,
    fix: "Inline or bundle external references into the OpenAPI document, or fix the broken local $ref pointer.",
  });
}

function expandScalarBranches(branches: NormalizedSchema[]): NormalizedSchema[] {
  return branches.flatMap((branch) =>
    isScalarComparable(branch) && branch.types && branch.types.length > 1
      ? branch.types.map((type) => ({ ...branch, types: [type] }))
      : [branch],
  );
}

function compareUnions(
  baseDoc: OpenApiDocument,
  headDoc: OpenApiDocument,
  base: NormalizedSchema,
  head: NormalizedSchema,
  context: {
    mode: "request" | "response";
    location: string;
    searchKey: string;
    findings: OpenApiFinding[];
  },
): boolean {
  if (!base.unionBranches && !head.unionBranches) return false;
  const { mode, location, searchKey, findings } = context;
  const rawBaseBranches = base.unionBranches
    ? base.unionBranches.map((branch) => normalizeSchema(baseDoc, branch, base.seenRefs))
    : [base];
  const rawHeadBranches = head.unionBranches
    ? head.unionBranches.map((branch) => normalizeSchema(headDoc, branch, head.seenRefs))
    : [head];
  const allScalar =
    rawBaseBranches.every(isScalarComparable) && rawHeadBranches.every(isScalarComparable);

  if (!allScalar) {
    const rawBase = base.unionBranches?.map(stableSerialize).toSorted();
    const rawHead = head.unionBranches?.map(stableSerialize).toSorted();
    if (rawBase && rawHead && stableSerialize(rawBase) === stableSerialize(rawHead)) return true;
    findings.push({
      direction: "backward",
      rule: "unsupported-schema-comparison",
      location,
      searchKey,
      message: `Changed ${base.unionKind ?? head.unionKind ?? "union"} composition at ${location} cannot be proven compatible automatically.`,
      fix: "Keep union branches backward-compatible and verify existing clients manually, or simplify the schema.",
    });
    return true;
  }

  const baseBranches = expandScalarBranches(rawBaseBranches);
  const headBranches = expandScalarBranches(rawHeadBranches);
  const baseKeys = baseBranches.map((b) => stableSerialize(b.types ?? b)).toSorted();
  const headKeys = headBranches.map((b) => stableSerialize(b.types ?? b)).toSorted();

  if (mode === "request") {
    for (const branch of baseBranches) {
      if (!headBranches.some((candidate) => isScalarSubsumed(branch, candidate))) {
        const label = branch.types?.join(" | ") ?? "unconstrained";
        findings.push({
          direction: "backward",
          rule: "removed-request-union-branch",
          location,
          searchKey,
          message: `Request union at ${location} no longer accepts branch (${label}).`,
          fix: "Keep accepting every branch from the previous union so older clients remain valid.",
        });
      }
    }
  } else {
    for (const branch of headBranches) {
      if (!baseBranches.some((candidate) => isScalarSubsumed(branch, candidate))) {
        const label = branch.types?.join(" | ") ?? "unconstrained";
        findings.push({
          direction: "backward",
          rule: "added-response-union-branch",
          location,
          searchKey,
          message: `Response union at ${location} added branch (${label}) not accepted by older clients (was ${baseKeys.join(", ")}, now ${headKeys.join(", ")}).`,
          fix: "Keep response shapes within the previously documented union, or add a new optional field.",
        });
      }
    }
  }
  return true;
}

function compareTypes(
  base: NormalizedSchema,
  head: NormalizedSchema,
  mode: "request" | "response",
  location: string,
  searchKey: string,
  findings: OpenApiFinding[],
): void {
  if (mode === "request") {
    if (base.types === undefined && head.types !== undefined) {
      findings.push({
        direction: "backward",
        rule: "incompatible-request-type",
        location,
        searchKey,
        message: `Request schema at ${location} narrowed an unconstrained value to ${head.types.join(" | ")}.`,
        fix: "Keep accepting previously allowed request types, or introduce a new optional field.",
      });
      return;
    }
    if (base.types !== undefined && head.types !== undefined) {
      const dropped = base.types.filter((t) => !isCompatibleType(t, head.types!));
      if (dropped.length === 1 && dropped[0] === "null" && base.types.length > 1) {
        findings.push({
          direction: "backward",
          rule: "request-became-non-nullable",
          location,
          searchKey,
          message: `Request schema at ${location} changed from nullable to non-nullable.`,
          fix: "Continue accepting null from older clients, or default null values on the server.",
        });
      } else if (dropped.length > 0) {
        findings.push({
          direction: "backward",
          rule: "incompatible-request-type",
          location,
          searchKey,
          message: `Request schema at ${location} dropped accepted type(s) ${dropped.join(", ")} (now ${head.types.join(" | ")}).`,
          fix: "Accept both the previous and new request types, or introduce a new optional field.",
        });
      }
    }
    return;
  }

  if (base.types !== undefined && head.types === undefined) {
    findings.push({
      direction: "backward",
      rule: "incompatible-response-type",
      location,
      searchKey,
      message: `Response schema at ${location} widened from ${base.types.join(" | ")} to unconstrained.`,
      fix: "Keep returning the documented response type for older clients.",
    });
    return;
  }
  if (base.types !== undefined && head.types !== undefined) {
    const added = head.types.filter((t) => !isCompatibleType(t, base.types!));
    if (added.length === 1 && added[0] === "null" && head.types.length > 1) {
      findings.push({
        direction: "backward",
        rule: "response-became-nullable",
        location,
        searchKey,
        message: `Response schema at ${location} changed from non-nullable to nullable.`,
        fix: "Keep returning a non-null value for older clients, or add a new optional field.",
      });
    } else if (added.length > 0) {
      findings.push({
        direction: "backward",
        rule: "incompatible-response-type",
        location,
        searchKey,
        message: `Response schema at ${location} changed type from ${base.types.join(" | ")} to ${head.types.join(" | ")}.`,
        fix: "Keep the existing response type for older clients, or add a new response field.",
      });
    }
  }
}

function compareRequestBounds(
  base: NormalizedSchema,
  head: NormalizedSchema,
  location: string,
  searchKey: string,
  findings: OpenApiFinding[],
): void {
  const push = (detail: string): void => {
    findings.push({
      direction: "backward",
      rule: "tightened-request-constraint",
      location,
      searchKey,
      message: `Request schema at ${location} ${detail}.`,
      fix: "Keep request validation at least as permissive as the base contract for older clients.",
    });
  };
  if (head.minLength !== undefined && head.minLength > (base.minLength ?? 0)) {
    push(
      base.minLength === undefined
        ? `added minLength ${head.minLength}`
        : `raised minLength from ${base.minLength} to ${head.minLength}`,
    );
  }
  if (head.maxLength !== undefined && head.maxLength < (base.maxLength ?? Infinity)) {
    push(
      base.maxLength === undefined
        ? `added maxLength ${head.maxLength}`
        : `lowered maxLength from ${base.maxLength} to ${head.maxLength}`,
    );
  }
  if (head.minimum !== undefined && head.minimum > (base.minimum ?? -Infinity)) {
    push(
      base.minimum === undefined
        ? `added minimum ${head.minimum}`
        : `raised minimum from ${base.minimum} to ${head.minimum}`,
    );
  }
  if (head.maximum !== undefined && head.maximum < (base.maximum ?? Infinity)) {
    push(
      base.maximum === undefined
        ? `added maximum ${head.maximum}`
        : `lowered maximum from ${base.maximum} to ${head.maximum}`,
    );
  }
  if (
    head.exclusiveMinimum !== undefined &&
    head.exclusiveMinimum > (base.exclusiveMinimum ?? -Infinity)
  ) {
    push(
      base.exclusiveMinimum === undefined
        ? `added exclusiveMinimum ${head.exclusiveMinimum}`
        : `raised exclusiveMinimum from ${base.exclusiveMinimum} to ${head.exclusiveMinimum}`,
    );
  }
  if (
    head.exclusiveMaximum !== undefined &&
    head.exclusiveMaximum < (base.exclusiveMaximum ?? Infinity)
  ) {
    push(
      base.exclusiveMaximum === undefined
        ? `added exclusiveMaximum ${head.exclusiveMaximum}`
        : `lowered exclusiveMaximum from ${base.exclusiveMaximum} to ${head.exclusiveMaximum}`,
    );
  }
  if (head.minItems !== undefined && head.minItems > (base.minItems ?? 0)) {
    push(
      base.minItems === undefined
        ? `added minItems ${head.minItems}`
        : `raised minItems from ${base.minItems} to ${head.minItems}`,
    );
  }
  if (head.maxItems !== undefined && head.maxItems < (base.maxItems ?? Infinity)) {
    push(
      base.maxItems === undefined
        ? `added maxItems ${head.maxItems}`
        : `lowered maxItems from ${base.maxItems} to ${head.maxItems}`,
    );
  }
  const addedPatterns = head.patterns.filter((p) => !base.patterns.includes(p));
  if (addedPatterns.length > 0) {
    push(`added regex pattern constraint (${addedPatterns.join(", ")})`);
  }
  if (base.additionalProperties !== false && head.additionalProperties === false) {
    push("disallowed additionalProperties");
  }
}

export function diffSchemas(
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
    baseSeen: ReadonlySet<string>;
    headSeen: ReadonlySet<string>;
  },
): void {
  if (context.depth > 12) return;
  const { mode, location, searchKey, findings } = context;

  if (sameUnresolvedNode(baseDoc, headDoc, baseRaw, headRaw)) return;

  const base = normalizeSchema(baseDoc, baseRaw, context.baseSeen);
  const head = normalizeSchema(headDoc, headRaw, context.headSeen);

  const unresolved = [...new Set([...base.unresolvedRefs, ...head.unresolvedRefs])].toSorted();
  if (unresolved.length > 0) {
    if (
      stableSerialize(base.unresolvedRefs) === stableSerialize(head.unresolvedRefs) &&
      stableSerialize(baseRaw) === stableSerialize(headRaw)
    ) {
      return;
    }
    for (const ref of unresolved) reportUnresolved(findings, location, searchKey, ref);
    return;
  }

  const unsupported = [
    ...new Set([...base.unsupportedKeywords, ...head.unsupportedKeywords]),
  ].toSorted();
  if (unsupported.length > 0 && stableSerialize(baseRaw) !== stableSerialize(headRaw)) {
    findings.push({
      direction: "backward",
      rule: "unsupported-schema-comparison",
      location,
      searchKey,
      message: `Schema at ${location} uses ${unsupported.join(", ")} which cannot be verified automatically.`,
      fix: "Verify backward compatibility manually or rewrite using standard OpenAPI object/enum keywords.",
    });
    return;
  }

  if (compareUnions(baseDoc, headDoc, base, head, { mode, location, searchKey, findings })) return;

  compareTypes(base, head, mode, location, searchKey, findings);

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

  if (mode === "request") compareRequestBounds(base, head, location, searchKey, findings);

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
      baseSeen: base.seenRefs,
      headSeen: head.seenRefs,
    });
  }

  if (base.items && head.items) {
    diffSchemas(baseDoc, headDoc, base.items, head.items, {
      mode,
      location: `${location}[]`,
      searchKey,
      findings,
      depth: context.depth + 1,
      baseSeen: base.seenRefs,
      headSeen: head.seenRefs,
    });
  }
}

export function inspectOpenEnumSchema(
  doc: OpenApiDocument,
  openEnumFields: readonly string[],
  raw: unknown,
  location: string,
  fieldName: string | undefined,
  depth: number,
  seenRefs: ReadonlySet<string>,
  findings: OpenApiFinding[],
): void {
  if (depth > 12) return;
  const schema = normalizeSchema(doc, raw, seenRefs);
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
  if (schema.unionBranches) {
    for (const [index, branch] of schema.unionBranches.entries()) {
      inspectOpenEnumSchema(
        doc,
        openEnumFields,
        branch,
        `${location}[${index}]`,
        fieldName,
        depth + 1,
        schema.seenRefs,
        findings,
      );
    }
  }
  for (const name of [...schema.properties.keys()].toSorted()) {
    inspectOpenEnumSchema(
      doc,
      openEnumFields,
      schema.properties.get(name),
      `${location}.${name}`,
      name,
      depth + 1,
      schema.seenRefs,
      findings,
    );
  }
  if (schema.items && isRecord(schema.items)) {
    inspectOpenEnumSchema(
      doc,
      openEnumFields,
      schema.items,
      `${location}[]`,
      undefined,
      depth + 1,
      schema.seenRefs,
      findings,
    );
  }
}
