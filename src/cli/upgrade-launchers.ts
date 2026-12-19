import {
  parseSync,
  Visitor,
  type ParamPattern,
  type Expression,
  type MemberExpression,
} from "oxc-parser";
import { EnvironmentError } from "./git.ts";

type Scope = {
  fn: boolean;
  bindings: Map<string, "parameter" | "local" | "process">;
};

function bind(scope: Scope, target: ParamPattern, kind: "parameter" | "local"): void {
  switch (target.type) {
    case "Identifier":
      scope.bindings.set(target.name, scope.bindings.has(target.name) ? "local" : kind);
      break;
    case "AssignmentPattern":
      bind(scope, target.left, kind);
      break;
    case "RestElement":
      bind(scope, target.argument, kind);
      break;
    case "TSParameterProperty":
      bind(scope, target.parameter, kind);
      break;
    case "ObjectPattern":
      for (const prop of target.properties)
        bind(scope, prop.type === "Property" ? prop.value : prop.argument, kind);
      break;
    case "ArrayPattern":
      for (const item of target.elements) if (item) bind(scope, item, kind);
  }
}

// Match the rule's unwrap() for the process object and the launcher receiver
// (`options!.env`, `(options as T).env`).
function unwrap(node: Expression): Expression {
  while (
    node.type === "TSAsExpression" ||
    node.type === "TSNonNullExpression" ||
    node.type === "TSSatisfiesExpression" ||
    node.type === "TSTypeAssertion" ||
    node.type === "TSInstantiationExpression" ||
    node.type === "ParenthesizedExpression" ||
    node.type === "ChainExpression"
  )
    node = node.expression;
  return node;
}

function member(node: Expression, name: string): node is MemberExpression {
  if (node.type !== "MemberExpression") return false;
  if (!node.computed) return node.property.name === name;
  const key = unwrap(node.property);
  return (
    (key.type === "Literal" && key.value === name) ||
    (key.type === "TemplateLiteral" &&
      !key.expressions.length &&
      key.quasis[0]?.value.cooked === name)
  );
}

// Doctor cannot execute the project's plugins. Keep a lexical preview of the changed
// initializer only. Resolve after traversal so later block declarations also shadow.
export function launcherFallbacks(file: string, source: string): number[] {
  const parsed = parseSync(file, source, {
    sourceType: "unambiguous",
    preserveParens: false,
    ...(file.endsWith(".js") ? { lang: "jsx" } : {}),
  });
  if (parsed.errors.length)
    throw new EnvironmentError(`Could not inspect launcher defaults in ${file}.`);
  const scopes: Scope[] = [];
  const enter = (): Scope => {
    const scope = { fn: false, bindings: new Map() };
    scopes.push(scope);
    return scope;
  };
  const leave = () => {
    scopes.pop();
  };
  const current = () => scopes.at(-1)!;
  const fn = ({ params }: { params: ParamPattern[] }) => {
    const scope = enter();
    scope.fn = true;
    for (const param of params) bind(scope, param, "parameter");
  };
  const pending: { scopes: Scope[]; receiver: Expression; env: MemberExpression }[] = [];
  enter();
  new Visitor({
    ImportDeclaration(node) {
      const builtin = ["node:process", "process"].includes(node.source.value);
      for (const spec of node.specifiers) {
        const processImport =
          builtin &&
          (spec.type !== "ImportSpecifier" ||
            (spec.imported.type === "Identifier" ? spec.imported.name : spec.imported.value) ===
              "default");
        current().bindings.set(spec.local.name, processImport ? "process" : "local");
      }
    },
    ClassDeclaration(node) {
      if (node.id) bind(current(), node.id, "local");
    },
    FunctionDeclaration(node) {
      if (node.id) bind(current(), node.id, "local");
      fn(node);
    },
    "FunctionDeclaration:exit": leave,
    FunctionExpression: fn,
    "FunctionExpression:exit": leave,
    ArrowFunctionExpression: fn,
    "ArrowFunctionExpression:exit": leave,
    // Like the rule, a class static block is a boundary: it has no parameters of its own, and
    // `var` declarations inside it stay inside it.
    StaticBlock() {
      enter().fn = true;
    },
    "StaticBlock:exit": leave,
    BlockStatement: enter,
    "BlockStatement:exit": leave,
    CatchClause(node) {
      const block = enter();
      if (node.param) bind(block, node.param, "local");
    },
    "CatchClause:exit": leave,
    SwitchStatement: enter,
    "SwitchStatement:exit": leave,
    ForStatement: enter,
    "ForStatement:exit": leave,
    ForInStatement: enter,
    "ForInStatement:exit": leave,
    ForOfStatement: enter,
    "ForOfStatement:exit": leave,
    VariableDeclaration({ kind, declarations }) {
      const scope = kind === "var" ? (scopes.findLast((s) => s.fn) ?? scopes[0]!) : current();
      for (const { id, init } of declarations) {
        bind(scope, id, "local");
        if (
          kind === "const" &&
          id.type === "Identifier" &&
          id.name === "env" &&
          init?.type === "LogicalExpression" &&
          init.operator === "??" &&
          member(init.left, "env") &&
          member(init.right, "env")
        ) {
          pending.push({ scopes: [...scopes], receiver: init.left.object, env: init.right });
        }
      }
    },
  }).visit(parsed.program);
  const lines = [];
  for (const { scopes: chain, receiver, env } of pending) {
    const binding = (name: string) => chain.findLast((s) => s.bindings.has(name));
    const obj = unwrap(env.object);
    if (obj.type === "Identifier") {
      const kind = binding(obj.name)?.bindings.get(obj.name);
      if (kind ? kind !== "process" : obj.name !== "process") continue;
    } else {
      if (!member(obj, "process")) continue;
      const base = unwrap(obj.object);
      if (
        base.type !== "Identifier" ||
        !["globalThis", "window", "self", "global"].includes(base.name) ||
        binding(base.name)
      )
        continue;
    }
    // Type aliases and interfaces are never bound, so a same-named type cannot hide a parameter.
    const nearest = chain.findLast((s) => s.fn);
    const target = unwrap(receiver);
    if (
      target.type === "Identifier" &&
      nearest &&
      binding(target.name) === nearest &&
      nearest.bindings.get(target.name) === "parameter"
    )
      continue;
    lines.push(source.slice(0, env.start).split("\n").length);
  }
  return lines;
}
