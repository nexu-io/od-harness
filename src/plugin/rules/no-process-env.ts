// od/no-process-env: reading process.env outside the env registry module, through the global
// `process`, `globalThis.process`, an import of the process module, or destructuring.
import type { TSESTree } from "@typescript-eslint/types";
import { CONFIG_EXEMPTION, docsUrl, message } from "../meta.ts";
import type { RuleOptions } from "../rule-options.ts";
import type { Node, RuleContext, RuleListener, RuleModule, Variable } from "../types.ts";
import { findVariable, isGlobalObject, propertyName, staticString, unwrap } from "../utils/ast.ts";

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
        properties: { registry: { type: "string" } },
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

    return {
      MemberExpression(node: TSESTree.MemberExpression) {
        if (propertyName(node) === "env" && isProcess(node.object)) report(node);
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
  },
};
