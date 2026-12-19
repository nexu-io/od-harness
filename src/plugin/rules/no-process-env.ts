// od/no-process-env: reading process.env outside the env registry module, through the global
// `process`, `globalThis.process`, an import of the process module, or destructuring.
import type { TSESTree } from "@typescript-eslint/types";
import { CONFIG_EXEMPTION, docsUrl, message } from "../meta.ts";
import type { RuleOptions } from "../rule-options.ts";
import type {
  Definition,
  Node,
  RuleContext,
  RuleListener,
  RuleModule,
  Variable,
} from "../types.ts";
import {
  calleeName,
  definitionOf,
  findVariable,
  isGlobalObject,
  propertyName,
  staticString,
  unwrap,
} from "../utils/ast.ts";

const RULE = "no-process-env";
const PROCESS_MODULES: ReadonlySet<string> = new Set(["process", "node:process"]);

function moduleName(node: Node | null | undefined): string | null {
  if (node?.type === "Identifier") return node.name;
  return staticString(node);
}

/** An import or re-export declaration whose source is the process module. */
function fromProcessModule(declaration: Node | undefined): boolean {
  return (
    (declaration?.type === "ImportDeclaration" || declaration?.type === "ExportNamedDeclaration") &&
    PROCESS_MODULES.has(String(declaration.source?.value))
  );
}

/** A binding of the process module itself: `import process from`, `import * as p from`. */
function isProcessModuleBinding(variable: Variable): boolean {
  return variable.defs.some(({ node }) => {
    if (!fromProcessModule(node.parent)) return false;
    if (node.type === "ImportDefaultSpecifier" || node.type === "ImportNamespaceSpecifier") {
      return true;
    }
    return node.type === "ImportSpecifier" && moduleName(node.imported) === "default";
  });
}

/** The name of a destructured property (`{ env }`, `{ env: e }`, `{ ["env"]: e }`). */
function keyName(property: TSESTree.Property): string | null {
  if (!property.computed && property.key.type === "Identifier") return property.key.name;
  return staticString(property.key);
}

/**
 * The definitions of the value an identifier reads. A `type` or `interface` with the same name
 * shares the variable or sits in an inner scope, but declares no value, so it is skipped.
 */
function valueDefinitions(context: RuleContext, node: TSESTree.Identifier): Definition[] | null {
  let scope: ReturnType<RuleContext["sourceCode"]["getScope"]> | null =
    context.sourceCode.getScope(node);
  for (; scope; scope = scope.upper) {
    const defs = scope.set.get(node.name)?.defs.filter((def) => def.type !== "Type");
    if (defs?.length) return defs;
  }
  return null;
}

/** Only the nearest function can supply the launcher options for this fallback. */
function isLauncherParameter(context: RuleContext, member: Node): boolean {
  if (member.type !== "MemberExpression") return false;
  // `options!.env`, `(options as T).env` and `(options satisfies T).env` read the same binding.
  const receiver = unwrap(member.object);
  if (receiver?.type !== "Identifier") return false;
  const defs = valueDefinitions(context, receiver);
  if (defs?.length !== 1 || defs[0]?.type !== "Parameter") return false;
  for (let node: Node | undefined = member.parent; node; node = node.parent) {
    // A class static block runs in its own scope, so it cannot see the options as its own input.
    if (node.type === "StaticBlock") return false;
    if (
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression"
    ) {
      return defs[0].node === node;
    }
  }
  return false;
}

/** Parameter defaults may inject the whole environment or the executable search path. */
function isLauncherDefault(
  context: RuleContext,
  env: TSESTree.MemberExpression,
  requireParameter: boolean,
): boolean {
  let value: Node = env;
  const parent = env.parent;
  if (
    parent?.type === "LogicalExpression" &&
    parent.operator === "??" &&
    parent.right === env &&
    propertyName(parent.left) === "env"
  ) {
    const declaration = parent.parent;
    return (
      declaration?.type === "VariableDeclarator" &&
      declaration.id.type === "Identifier" &&
      declaration.parent?.kind === "const" &&
      declaration.id.name === "env" &&
      (!requireParameter || isLauncherParameter(context, parent.left))
    );
  }
  if (parent?.type === "MemberExpression" && propertyName(parent) === "PATH") {
    value = parent;
    const fallback = parent.parent;
    if (
      fallback?.type === "LogicalExpression" &&
      fallback.left === parent &&
      (fallback.operator === "||" || fallback.operator === "??") &&
      staticString(fallback.right) === ""
    ) {
      value = fallback;
    }
  }
  const assignment = value.parent;
  if (
    assignment?.type !== "AssignmentPattern" ||
    assignment.right !== value ||
    assignment.left.type !== "Identifier"
  )
    return false;
  const property = assignment.parent;
  const parameter =
    property?.type === "Property" && property.parent?.type === "ObjectPattern"
      ? property.parent
      : assignment;
  const fn =
    parameter.parent?.type === "AssignmentPattern" ? parameter.parent.parent : parameter.parent;
  return (
    fn?.type === "FunctionDeclaration" ||
    fn?.type === "FunctionExpression" ||
    fn?.type === "ArrowFunctionExpression"
  );
}

const CHILD_CALLS = new Set([
  "spawn",
  "spawnSync",
  "fork",
  "exec",
  "execSync",
  "execFile",
  "execFileSync",
]);

/** Track the env option, including a const object assembled before the child call. */
function collectChildEnv(
  context: RuleContext,
  call: TSESTree.CallExpression,
  allowed: Set<Node>,
): void {
  if (!CHILD_CALLS.has(calleeName(call.callee) ?? "")) return;
  for (const argument of call.arguments.slice(1, 3)) {
    if (argument.type !== "ObjectExpression") continue;
    for (const property of argument.properties) {
      if (property.type !== "Property" || keyName(property) !== "env") continue;
      const value = property.value;
      if (value.type !== "Identifier") {
        allowed.add(value);
        continue;
      }
      const declaration = definitionOf(context, value)?.node;
      if (
        declaration?.type === "VariableDeclarator" &&
        declaration.id.type === "Identifier" &&
        declaration.parent?.kind === "const" &&
        declaration.init?.type === "ObjectExpression"
      )
        allowed.add(declaration.init);
    }
  }
}

function isChildEnv(env: TSESTree.MemberExpression, allowed: Set<Node>, reads: Set<Node>): boolean {
  if (allowed.has(env)) return true;
  const parent = env.parent;
  if (parent?.type === "SpreadElement") return allowed.has(parent.parent);
  if (parent?.type !== "MemberExpression" || propertyName(parent) !== "PATH") return false;
  // PATH may be checked for an empty string and passed to a path builder.
  let value: Node = parent;
  while (
    value.parent?.type === "ConditionalExpression" ||
    value.parent?.type === "BinaryExpression" ||
    value.parent?.type === "CallExpression" ||
    value.parent?.type === "LogicalExpression" ||
    value.parent?.type === "TemplateLiteral" ||
    value.parent?.type === "ArrayExpression"
  ) {
    value = value.parent;
  }
  const property = value.parent;
  return (
    property?.type === "Property" &&
    property.value === value &&
    keyName(property) === "PATH" &&
    allowed.has(property.parent) &&
    property.parent.type === "ObjectExpression" &&
    property.parent.properties.some((p) => p.type === "SpreadElement" && reads.has(p.argument))
  );
}

export const noProcessEnv: RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow process.env outside the env registry",
      url: docsUrl(RULE),
    },
    schema: [
      {
        type: "object",
        properties: {
          allowLauncherEnv: { type: "boolean" },
          requireLauncherEnvParameter: { type: "boolean" },
          registry: { type: "string" },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      processEnv: message(RULE, {
        violation:
          "process.env is read outside the env registry, so the variable has no declared type, default, owner or documentation, and parsing drifts between call sites.",
        fix: "declare the variable once in {{registry}} (name, type, default, description) and import the typed value from there.",
        exemption: CONFIG_EXEMPTION,
      }),
    },
  },
  create(context: RuleContext): RuleListener {
    const options = (context.options[0] ?? {}) as RuleOptions[typeof RULE];
    const registry = options.registry
      ? `the env registry (${options.registry})`
      : "the env registry module";
    function report(node: Node): void {
      context.report({ node, messageId: "processEnv", data: { registry } });
    }

    /** The global `process`, `globalThis.process` (window, self, global) or the imported module. */
    function isProcess(input: Node | null | undefined): boolean {
      const node = unwrap(input);
      if (node?.type === "Identifier") {
        const variable = findVariable(context, node, node.name);
        if (!variable || variable.defs.length === 0) return node.name === "process";
        return isProcessModuleBinding(variable);
      }
      if (node?.type === "MemberExpression") {
        return propertyName(node) === "process" && isGlobalObject(context, node.object, ["global"]);
      }
      return false;
    }

    function checkDestructuring(pattern: Node, init: Node | null | undefined): void {
      if (pattern.type !== "ObjectPattern" || !isProcess(init)) return;
      for (const property of pattern.properties) {
        if (property.type === "Property" && keyName(property) === "env") report(property);
      }
    }

    function checkSpecifiers(node: TSESTree.ImportDeclaration | TSESTree.ExportNamedDeclaration) {
      if (!fromProcessModule(node)) return;
      if (
        node.type === "ImportDeclaration" ? node.importKind === "type" : node.exportKind === "type"
      ) {
        return;
      }
      for (const specifier of node.specifiers) {
        if ("importKind" in specifier && specifier.importKind === "type") continue;
        const name =
          specifier.type === "ImportSpecifier"
            ? moduleName(specifier.imported)
            : specifier.type === "ExportSpecifier"
              ? moduleName(specifier.local)
              : null;
        if (name === "env") report(specifier);
      }
    }

    const reads = new Set<TSESTree.MemberExpression>();
    const listeners: RuleListener = {
      MemberExpression(node: TSESTree.MemberExpression) {
        if (propertyName(node) !== "env" || !isProcess(node.object)) return;
        if (!options.allowLauncherEnv) report(node);
        else if (!isLauncherDefault(context, node, options.requireLauncherEnvParameter !== false)) {
          reads.add(node);
        }
      },
      VariableDeclarator(node: TSESTree.VariableDeclarator) {
        checkDestructuring(node.id, node.init);
      },
      AssignmentExpression(node: TSESTree.AssignmentExpression) {
        checkDestructuring(node.left, node.right);
      },
      ImportDeclaration: checkSpecifiers,
      ExportNamedDeclaration: checkSpecifiers,
    };
    if (options.allowLauncherEnv) {
      // A const env object can precede the child call that uses it.
      const allowed = new Set<Node>();
      listeners.CallExpression = (node: TSESTree.CallExpression) =>
        collectChildEnv(context, node, allowed);
      listeners["Program:exit"] = () => {
        for (const node of reads) {
          if (!isChildEnv(node, allowed, reads)) report(node);
        }
      };
    }
    return listeners;
  },
};
