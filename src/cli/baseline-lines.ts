import { LineCounter, isMap, isScalar, parseDocument } from "yaml";

/** Locate entries in JSON already validated by the gate. Parse only when a finding needs a line. */
export function baselineLines(text: string): (...keys: string[]) => number {
  const counter = new LineCounter();
  let document: ReturnType<typeof parseDocument> | undefined;
  const entries = new WeakMap<object, Map<string, { value: unknown; offset: number }>>();
  return (...keys) => {
    document ??= parseDocument(text, { schema: "json", lineCounter: counter, uniqueKeys: false });
    if (document.errors.length > 0) return 1;
    let node: unknown = document.contents;
    let offset = 0;
    for (const key of keys) {
      if (!isMap(node)) return 1;
      let lookup = entries.get(node);
      if (!lookup) {
        lookup = new Map();
        for (const { key: entryKey, value } of node.items) {
          if (!isScalar(entryKey) || typeof entryKey.value !== "string") continue;
          const range = isScalar(value) ? value.range : entryKey.range;
          lookup.set(entryKey.value, { value, offset: range?.[0] ?? 0 });
        }
        entries.set(node, lookup);
      }
      const entry = lookup.get(key);
      if (!entry) return 1;
      node = entry.value;
      offset = entry.offset;
    }
    return counter.linePos(offset).line;
  };
}
