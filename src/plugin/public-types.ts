// Types that appear in the published declaration file. They must not reference parser AST types
// (typescript-eslint is a development dependency only). They are structural on purpose: the plugin
// can be handed to ESLint (`plugins: { od }`, `RuleTester`) or Oxlint's RuleTester, and a rule's
// `create` called with either runner's context, without casts (test/public-types.test.ts).

/**
 * A node handler. Declared through a method so that its parameter is checked bivariantly: each
 * handler declares its concrete node type, and ESLint's and Oxlint's listener types accept it.
 */
type NodeHandler = { handle(node: unknown): void }["handle"];

export type RuleListener = Record<string, NodeHandler>;

/** The parts of the rule context the od rules read. ESLint's and Oxlint's contexts have them. */
export interface RuleContextLike {
  readonly id: string;
  readonly options: readonly unknown[];
  readonly filename: string;
  readonly cwd: string;
  readonly sourceCode: object;
  report(descriptor: object): void;
}

export interface RuleMeta {
  type: "problem" | "suggestion" | "layout";
  docs: { description: string; url: string };
  schema: readonly unknown[];
  messages: Record<string, string>;
}

export interface PluginRule {
  meta: RuleMeta;
  create(context: RuleContextLike): RuleListener;
}

export interface Plugin {
  meta: { name: string; version: string };
  rules: Record<string, PluginRule>;
}
