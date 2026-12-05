// Minimal, runner-neutral rule types. Only the parts of the ESLint rule API that Oxlint's JS
// plugin runtime also implements are described here (no parserServices, no type information).
import type { TSESTree } from "@typescript-eslint/types";
import type { RuleListener, RuleMeta } from "./public-types.ts";

export type { RuleListener };

export type Node = TSESTree.Node;

export interface Comment {
  type: "Line" | "Block" | "Shebang";
  value: string;
  range: [number, number];
  loc: { start: { line: number; column: number }; end: { line: number; column: number } };
}

/** A scope definition: `type` is "Variable", "Parameter", "FunctionName", "ImportBinding", … */
export interface Definition {
  type: string;
  /** The identifier the definition binds. */
  name: Node;
  node: Node;
}

export interface Variable {
  name: string;
  defs: readonly Definition[];
}

interface Scope {
  type: string;
  set: Map<string, Variable>;
  upper: Scope | null;
}

interface SourceCode {
  readonly lines: readonly string[];
  visitorKeys: Record<string, readonly string[] | undefined>;
  getAllComments(): Comment[];
  getScope(node: Node): Scope;
  getText(node?: Node): string;
}

type ReportDescriptor = {
  messageId: string;
  data?: Record<string, string>;
} & ({ node: Node } | { loc: Comment["loc"] });

export interface RuleContext {
  readonly id: string;
  readonly options: readonly unknown[];
  readonly filename: string;
  readonly cwd: string;
  readonly sourceCode: SourceCode;
  report(descriptor: ReportDescriptor): void;
}

export interface RuleModule {
  meta: RuleMeta;
  create(context: RuleContext): RuleListener;
}
