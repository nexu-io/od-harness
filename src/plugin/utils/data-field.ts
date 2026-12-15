import type { Node } from "../types.ts";
import { staticString } from "./ast.ts";

/** Only data values flow through arrays and conditional arms. Stop at calls, JSX and nested keys. */
export function inDataField(value: Node, fields: ReadonlySet<string>): boolean {
  if (!fields.size) return false;
  let node = value;
  while (node.parent) {
    const parent: Node = node.parent;
    if (
      parent.type === "Property" &&
      parent.value === node &&
      parent.parent?.type === "ObjectExpression"
    ) {
      const name =
        !parent.computed && parent.key.type === "Identifier"
          ? parent.key.name
          : staticString(parent.key);
      return name !== null && fields.has(name);
    }
    if (
      parent.type !== "ArrayExpression" &&
      !(parent.type === "ConditionalExpression" && parent.test !== node) &&
      parent.type !== "TSAsExpression" &&
      parent.type !== "TSSatisfiesExpression"
    )
      return false;
    node = parent;
  }
  return false;
}
