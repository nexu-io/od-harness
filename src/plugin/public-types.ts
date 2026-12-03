// Types that appear in the published declaration file. They must not reference parser AST types
// (typescript-eslint is a development dependency only).

// Handlers receive concrete node types; `never` lets each handler declare its own node type.
export type RuleListener = Record<string, (node: never) => void>;

export interface RuleMeta {
  type: "problem" | "suggestion" | "layout";
  docs: { description: string; url: string };
  schema: readonly unknown[];
  messages: Record<string, string>;
}

export interface PluginRule {
  meta: RuleMeta;
  create(context: never): RuleListener;
}

export interface Plugin {
  meta: { name: string; version: string };
  rules: Record<string, PluginRule>;
}
