import type { TSESTree } from "@typescript-eslint/types";
import type { Definition, Node, RuleContext, Variable } from "../types.ts";

const WRAPPERS = new Set([
  "TSAsExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
  "ParenthesizedExpression",
  "ChainExpression",
]);

/** Look through TS-only wrappers, parentheses and optional chains. */
export function unwrap(node: Node | null | undefined): Node | null {
  let current = node ?? null;
  while (current && WRAPPERS.has(current.type)) {
    current = (current as unknown as { expression: Node }).expression;
  }
  return current;
}

/** The string value of a string literal or of a template literal without expressions. */
export function staticString(node: Node | null | undefined): string | null {
  const n = unwrap(node);
  if (!n) return null;
  if (n.type === "Literal" && typeof n.value === "string") return n.value;
  if (n.type === "TemplateLiteral" && n.expressions.length === 0) {
    const quasi = n.quasis[0];
    return quasi ? (quasi.value.cooked ?? quasi.value.raw) : "";
  }
  return null;
}

/** Name of a non-computed member property (`a.b` → "b", `a["b"]` → "b"). */
export function propertyName(node: Node): string | null {
  if (node.type !== "MemberExpression") return null;
  if (!node.computed && node.property.type === "Identifier") return node.property.name;
  if (node.computed) return staticString(node.property);
  return null;
}

/** Last name of a callee: `rm()` → "rm", `fs.promises.rm()` → "rm". */
export function calleeName(callee: Node): string | null {
  const c = unwrap(callee);
  if (!c) return null;
  if (c.type === "Identifier") return c.name;
  if (c.type === "MemberExpression") return propertyName(c);
  return null;
}

export function findVariable(context: RuleContext, node: Node, name: string): Variable | null {
  let scope: ReturnType<RuleContext["sourceCode"]["getScope"]> | null =
    context.sourceCode.getScope(node);
  while (scope) {
    const variable = scope.set.get(name);
    if (variable) return variable;
    scope = scope.upper;
  }
  return null;
}

/**
 * The definition an identifier reference resolves to, following scopes. Undefined for a global
 * and for names that are not references (`a.x`, `{ x: 1 }`).
 */
export function definitionOf(context: RuleContext, node: Node): Definition | undefined {
  if (node.type !== "Identifier") return undefined;
  const parent = node.parent;
  if (parent?.type === "MemberExpression" && parent.property === node && !parent.computed) {
    return undefined;
  }
  if (parent?.type === "Property" && parent.key === node && !parent.computed && !parent.shorthand) {
    return undefined;
  }
  return findVariable(context, node, node.name)?.defs[0];
}

/** `const x = <init>`: a declarator that binds one identifier (not a destructuring pattern). */
export function isSimpleDeclarator(node: Node): node is TSESTree.VariableDeclarator {
  return node.type === "VariableDeclarator" && node.id.type === "Identifier";
}

/**
 * The function a call invokes when it is a same-file function declaration or a variable bound
 * to a function expression (`function f() {}`, `const f = () => {}`).
 */
export function calledFunction(
  context: RuleContext,
  call: TSESTree.CallExpression,
): TSESTree.FunctionLike | null {
  const callee = unwrap(call.callee);
  if (callee?.type !== "Identifier") return null;
  const def = findVariable(context, callee, callee.name)?.defs[0];
  if (!def) return null;
  if (def.type === "FunctionName" && def.node.type === "FunctionDeclaration") return def.node;
  if (!isSimpleDeclarator(def.node)) return null;
  const init = unwrap(def.node.init);
  if (init?.type === "ArrowFunctionExpression" || init?.type === "FunctionExpression") return init;
  return null;
}

/** True when `name` at `node` refers to the global binding (not a local, parameter or import). */
export function isGlobalName(context: RuleContext, node: Node, name: string): boolean {
  const variable = findVariable(context, node, name);
  return !variable || variable.defs.length === 0;
}

const GLOBAL_OBJECTS: ReadonlySet<string> = new Set(["window", "globalThis", "self"]);

/** `window`, `globalThis` or `self` (or any of `extra`) as an unshadowed global identifier. */
export function isGlobalObject(
  context: RuleContext,
  node: Node,
  extra: readonly string[] = [],
): boolean {
  const n = unwrap(node);
  if (!n || n.type !== "Identifier") return false;
  if (!GLOBAL_OBJECTS.has(n.name) && !extra.includes(n.name)) return false;
  return isGlobalName(context, n, n.name);
}

/** Direct children of a node, using the parser's visitor keys. */
function childNodes(
  node: Node,
  visitorKeys: Record<string, readonly string[] | undefined>,
): Node[] {
  const record = node as unknown as Record<string, unknown>;
  const keys = visitorKeys[node.type] ?? Object.keys(record);
  const out: Node[] = [];
  for (const key of keys) {
    if (key === "parent" || key === "loc" || key === "range") continue;
    const value = record[key];
    if (Array.isArray(value)) {
      for (const item of value) if (isNode(item)) out.push(item);
    } else if (isNode(value)) {
      out.push(value);
    }
  }
  return out;
}

function isNode(value: unknown): value is Node {
  return typeof value === "object" && value !== null && typeof (value as Node).type === "string";
}

/** Depth-first search below (and including) `root`. */
export function someNode(
  root: Node,
  visitorKeys: Record<string, readonly string[] | undefined>,
  predicate: (node: Node) => boolean,
): boolean {
  const stack: Node[] = [root];
  while (stack.length > 0) {
    const node = stack.pop() as Node;
    if (predicate(node)) return true;
    stack.push(...childNodes(node, visitorKeys));
  }
  return false;
}

const TYPE_CONTAINERS = new Set([
  "TSTypeAnnotation",
  "TSTypeQuery",
  "TSTypeParameterInstantiation",
  "TSTypeParameterDeclaration",
  "TSInterfaceDeclaration",
  "TSTypeAliasDeclaration",
  "TSPropertySignature",
  "TSIndexSignature",
  // Members of a type literal, which `as` and `satisfies` hold without a TSTypeAnnotation.
  "TSTypeLiteral",
  "TSMethodSignature",
  "TSCallSignatureDeclaration",
  "TSConstructSignatureDeclaration",
  "TSTypePredicate",
  "TSTypeReference",
]);

/** Expressions whose `typeAnnotation` child is a type: `x as T`, `x satisfies T`, `<T>x`. */
const TYPE_OPERATORS = new Set(["TSAsExpression", "TSSatisfiesExpression", "TSTypeAssertion"]);

/** An ambient declaration (`declare const`, `declare class`, `declare module`, `declare global`). */
function isAmbient(node: Node): boolean {
  return (node as { declare?: unknown }).declare === true;
}

/**
 * True for nodes that only exist in type positions (`type X = "a"`, `typeof x`, the type of
 * `x as { a: "b" }`) or in ambient declarations, which emit no code (`declare const x = "a"`).
 */
export function isInTypePosition(node: Node): boolean {
  let child: Node = node;
  let current: Node | undefined = node.parent;
  let statement = false;
  while (current) {
    const type = current.type;
    if (isAmbient(current)) return true;
    if (!statement) {
      if (TYPE_CONTAINERS.has(type) || (type.startsWith("TS") && type.endsWith("Type"))) {
        return true;
      }
      if (
        TYPE_OPERATORS.has(type) &&
        (current as { typeAnnotation?: Node }).typeAnnotation === child
      ) {
        return true;
      }
      // Past the enclosing statement only an ambient ancestor (`declare module`) still counts.
      statement = type.endsWith("Statement") || type.endsWith("Declaration");
    }
    if (type === "Program") return false;
    child = current;
    current = current.parent;
  }
  return false;
}

/** True when a string literal is a module specifier (`import x from "a"`, `import("a")`). */
export function isModuleSource(node: Node): boolean {
  const parent = node.parent;
  if (!parent) return false;
  switch (parent.type) {
    case "ImportDeclaration":
    case "ExportAllDeclaration":
    case "ExportNamedDeclaration":
    case "ImportExpression":
      return parent.source === node;
    case "TSExternalModuleReference":
    case "TSImportType":
      return true;
    case "ImportAttribute":
    case "TSModuleDeclaration":
      return true;
    default:
      return false;
  }
}

export function compileRegExp(pattern: string, flags: string, option: string): RegExp {
  try {
    return new RegExp(pattern, flags);
  } catch (error) {
    throw new Error(`Invalid regular expression in option "${option}": ${String(error)}`, {
      cause: error,
    });
  }
}
