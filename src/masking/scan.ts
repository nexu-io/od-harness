import {
  parseSync,
  Visitor,
  type Argument,
  type CallExpression,
  type Expression,
  type ObjectExpression,
} from "oxc-parser";
import { isMap, isScalar, isSeq, parseDocument, type YAMLMap } from "yaml";

type Kind =
  | "skip"
  | "skipIf"
  | "todo"
  | "timeout"
  | "testTimeout"
  | "hookTimeout"
  | "retry"
  | "retries"
  | "timeout-minutes";
export interface Entry {
  scope: string;
  kind: Kind;
  value: number | string | undefined;
  line: number;
  reason: boolean;
  file: string;
}

const script = /\.[cm]?[jt]sx?$/;
const config = /(?:^|\/)(?:vitest|vite|playwright)\.config\./;
const workflow = /^\.github\/workflows\/[^/]+\.ya?ml$/;
export function eligible(file: string): boolean {
  return (
    workflow.test(file) ||
    (script.test(file) &&
      (config.test(file) || /(?:\.(?:test|spec)\.|(?:^|\/)(?:__tests__|tests?|e2e)\/)/.test(file)))
  );
}

function keyOf(
  obj: ObjectExpression,
  callback: (key: string, value: Expression, start: number) => void,
): void {
  for (const prop of obj.properties) {
    if (prop.type !== "Property") continue;
    const key = prop.key;
    if (key.type === "Identifier" && !prop.computed) callback(key.name, prop.value, prop.start);
    if (key.type === "Literal" && typeof key.value === "string")
      callback(key.value, prop.value, prop.start);
  }
}

function configValue(obj: ObjectExpression, key: string): Expression | undefined {
  let result: Expression | undefined;
  keyOf(obj, (name, value) => {
    if (name === key) result = value;
  });
  return result;
}

function chain(node: CallExpression, source: string) {
  let current = node.callee;
  const parts: string[] = [];
  let condition = "";
  while (
    current.type === "MemberExpression" ||
    current.type === "CallExpression" ||
    current.type === "TaggedTemplateExpression"
  ) {
    if (current.type === "TaggedTemplateExpression") {
      current = current.tag;
      continue;
    }
    if (current.type === "CallExpression") {
      if (
        current.callee.type === "MemberExpression" &&
        !current.callee.computed &&
        current.callee.property.name === "skipIf"
      ) {
        condition = source.slice(current.callee.end, current.end);
      }
      current = current.callee;
    } else {
      if (current.computed || current.object.type === "Super") return;
      parts.push(current.property.name);
      current = current.object;
    }
  }
  if (current.type !== "Identifier" || !["it", "test", "describe", "suite"].includes(current.name))
    return;
  return { parts, condition };
}

type Add = (
  scope: string,
  kind: Kind,
  value: Entry["value"],
  start: number,
  reason?: boolean,
) => void;
function tests(file: string, source: string, add: Add): void {
  const parsed = parseSync(file, source);
  if (parsed.errors.length) throw new Error("unreadable test");
  const reasons = parsed.comments.filter((c) => /\breason:\s*\S/i.test(c.value));
  const reasonAt = (offset: number) =>
    reasons.some(
      (c) => c.end <= offset && /^[ \t]*(?:\r?\n[ \t]*)?$/.test(source.slice(c.end, offset)),
    );
  function value(arg: Argument): number | string {
    return arg.type === "Literal" && typeof arg.value === "number"
      ? arg.value
      : source.slice(arg.start, arg.end);
  }
  function options(obj: ObjectExpression, scope: string, keys: Kind[], start: number) {
    let timeout = false;
    keyOf(obj, (key, arg, pos) => {
      const kind = keys.find((k) => k === key);
      if (!kind) return;
      if (kind === "timeout") timeout = true;
      let setting = value(arg);
      if (kind === "skip" || kind === "todo") {
        if (arg.type === "Literal" && arg.value === false) return;
        if (arg.type === "Literal" && arg.value === true) setting = "";
      }
      if (kind === "retry" && arg.type === "ObjectExpression") {
        keyOf(arg, (field, count) => {
          if (field === "count") setting = value(count);
        });
      }
      add(scope, kind, setting, pos, reasonAt(pos) || reasonAt(start));
    });
    return timeout;
  }
  // Walk only configuration scopes. A web server startup timeout is unrelated to a test timeout.
  function configuration(root: ObjectExpression, project?: number) {
    const playwright = file.includes("playwright.config.");
    const settings = playwright ? root : configValue(root, "test");
    const obj = settings?.type === "ObjectExpression" ? settings : undefined;
    const name = obj && configValue(obj, "name");
    const identity =
      project === undefined
        ? "root"
        : JSON.stringify(["project", name?.type === "Literal" ? name.value : project]);
    const scope = (playwright ? "playwright:" : "vitest:") + identity;
    const start = obj?.start ?? root.start;
    const limits: Kind[] = playwright ? ["timeout"] : ["testTimeout", "hookTimeout"];
    for (const kind of limits) {
      if (!obj || !configValue(obj, kind)) add(scope, kind, undefined, start, reasonAt(start));
    }
    if (!obj) return;
    options(obj, scope, [...limits, playwright ? "retries" : "retry"], start);
    if (playwright) {
      const assertion = configValue(obj, "expect");
      if (
        assertion?.type !== "ObjectExpression" ||
        !options(assertion, scope + ":expect", ["timeout"], assertion.start)
      )
        add(scope + ":expect", "timeout", undefined, start, reasonAt(start));
    }
    const projects = configValue(obj, "projects");
    if (project === undefined && projects?.type === "ArrayExpression") {
      for (const [index, item] of projects.elements.entries()) {
        if (item?.type === "ObjectExpression") configuration(item, index);
      }
    }
  }
  // Limit comparisons to exported settings. Helper objects can contain unrelated timeouts.
  const bindings = new Map<string, Expression>();
  if (config.test(file)) {
    for (const statement of parsed.program.body) {
      if (statement.type !== "VariableDeclaration") continue;
      for (const decl of statement.declarations) {
        if (decl.id.type === "Identifier" && decl.init) bindings.set(decl.id.name, decl.init);
      }
    }
  }
  function readConfig(expr: Expression | undefined) {
    const visited = new Set<Expression>();
    while (expr && !visited.has(expr)) {
      visited.add(expr);
      if (expr.type === "ObjectExpression") {
        configuration(expr);
        return;
      }
      if (expr.type === "Identifier") expr = bindings.get(expr.name);
      else if (expr.type === "CallExpression") {
        const arg = expr.arguments[0];
        expr = arg?.type === "SpreadElement" ? undefined : arg;
      } else if (expr.type === "ArrowFunctionExpression" && expr.body.type !== "BlockStatement")
        expr = expr.body;
      else if (
        expr.type === "TSAsExpression" ||
        expr.type === "TSSatisfiesExpression" ||
        expr.type === "ParenthesizedExpression"
      )
        expr = expr.expression;
      else return;
    }
  }
  const scopes: string[] = [];
  const owners = new Set<CallExpression>();
  const seen = new Set<number>();
  new Visitor({
    CallExpression(node) {
      if (seen.has(node.start)) return;
      const call = chain(node, source);
      if (!call) return;
      seen.add(node.start);
      const [title, second, third] = node.arguments;
      const name =
        title?.type === "Literal" && typeof title.value === "string"
          ? title.value
          : title
            ? source.slice(title.start, title.end)
            : "";
      // Playwright also accepts test.skip(condition, reason) inside a running test.
      const runtimeSkip =
        call.parts.includes("skip") &&
        scopes.length > 0 &&
        (second === undefined || (second.type === "Literal" && typeof second.value === "string")) &&
        !(title?.type === "Literal" && typeof title.value === "string");
      scopes.push(runtimeSkip ? "" : name);
      owners.add(node);
      const scope = JSON.stringify(scopes);
      const reason = reasonAt(node.start);
      for (const kind of ["skip", "todo", "skipIf"] as const) {
        if (call.parts.includes(kind))
          add(
            scope,
            kind,
            kind === "skipIf" ? call.condition : runtimeSkip ? name : "",
            node.start,
            reason,
          );
      }
      let explicit = false;
      if (second?.type === "ObjectExpression")
        explicit = options(second, scope, ["timeout", "retry", "skip", "todo"], node.start);
      if (third?.type === "ObjectExpression")
        explicit = options(third, scope, ["timeout", "retry", "skip", "todo"], node.start);
      else if (
        third &&
        third.type !== "ArrowFunctionExpression" &&
        third.type !== "FunctionExpression" &&
        second?.type !== "ObjectExpression"
      ) {
        explicit = true;
        add(scope, "timeout", value(third), third.start, reason || reasonAt(third.start));
      }
      if (!explicit) add(scope, "timeout", undefined, node.start, reason);
    },
    "CallExpression:exit"(node) {
      if (owners.has(node)) scopes.pop();
    },
    ExportDefaultDeclaration(node) {
      if (!config.test(file)) return;
      const expr = node.declaration;
      if (
        expr.type !== "ClassDeclaration" &&
        expr.type !== "FunctionDeclaration" &&
        expr.type !== "TSInterfaceDeclaration"
      )
        readConfig(expr);
    },
    AssignmentExpression(node) {
      const left = node.left;
      if (
        config.test(file) &&
        left.type === "MemberExpression" &&
        !left.computed &&
        left.object.type === "Identifier" &&
        left.object.name === "module" &&
        left.property.name === "exports"
      )
        readConfig(node.right);
    },
  }).visit(parsed.program);
}

function actions(source: string, add: Add): void {
  const doc = parseDocument(source, { logLevel: "silent" });
  if (doc.errors.length) throw new Error("unreadable workflow");
  const jobs = doc.get("jobs", true);
  if (!isMap(jobs)) return;
  function limit(map: YAMLMap, scope: string) {
    const field = map.get("timeout-minutes", true);
    const pos = field?.range?.[0] ?? map.range?.[0] ?? 0;
    const raw = isScalar(field) ? field.value : undefined;
    const value = field === undefined ? undefined : typeof raw === "number" ? raw : String(raw);
    const before = source.slice(0, pos).split("\n").at(-2) ?? "";
    add(scope, "timeout-minutes", value, pos, /^\s*#\s*reason:\s*\S/i.test(before));
  }
  for (const pair of jobs.items) {
    if (!isScalar(pair.key) || !isMap(pair.value)) continue;
    const job = String(pair.key.value);
    limit(pair.value, JSON.stringify([job]));
    const steps = pair.value.get("steps", true);
    if (!isSeq(steps)) continue;
    for (const [i, step] of steps.items.entries()) {
      if (!isMap(step)) continue;
      const id = step.get("id") ?? step.get("name") ?? i;
      limit(step, JSON.stringify([job, id]));
    }
  }
}

export function scan(file: string, source: string): Entry[] {
  const entries: Entry[] = [];
  const lines = source.split("\n");
  const starts = [0];
  for (const line of lines) starts.push(starts[starts.length - 1]! + line.length + 1);
  const add: Add = (scope, kind, value, start, reason = false) => {
    entries.push({
      file,
      scope,
      kind,
      value,
      line: starts.findIndex((offset) => offset > start),
      reason,
    });
  };
  if (workflow.test(file)) actions(source, add);
  else tests(file, source, add);
  return entries;
}
