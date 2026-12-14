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

function chain(node: CallExpression, source: string) {
  let current = node.callee;
  const parts: string[] = [];
  let condition = "";
  while (current.type === "MemberExpression" || current.type === "CallExpression") {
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
    ObjectExpression(node) {
      if (!config.test(file)) return;
      keyOf(node, (key, arg) => {
        if (key === "test" && arg.type === "ObjectExpression") {
          options(arg, "vitest", ["testTimeout", "hookTimeout", "retry"], arg.start);
        }
      });
      if (file.includes("playwright.config."))
        options(node, "playwright", ["timeout", "retries"], node.start);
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
