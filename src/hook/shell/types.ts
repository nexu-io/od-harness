// AST and analysis types for the zero-dependency POSIX sh parser (Plan 2.1.6).

// `unquoted` marks an expansion outside double quotes.
export type WordPart =
  | { readonly kind: "literal"; readonly text: string }
  | { readonly kind: "var"; readonly name: string }
  | {
      readonly kind: "cmdsub";
      readonly script: string;
      readonly raw: string;
      readonly unquoted?: boolean;
    }
  | { readonly kind: "procsub"; readonly direction: "<" | ">"; readonly script: string }
  | { readonly kind: "dynamic"; readonly raw: string; readonly unquoted?: boolean };

export interface ShellWord {
  readonly raw: string;
  readonly parts: readonly WordPart[];
  readonly quoted: boolean;
  /**
   * Quoting of each part, aligned with `parts`, when the word may undergo pathname expansion: for a
   * literal one character per text character (`u` unquoted, `q` from quotes or a backslash), for a
   * variable `u` or `q` (inside double quotes), and `""` for other parts.
   */
  readonly quoting?: readonly string[];
}

export interface ShellAssignment {
  readonly name: string;
  readonly value: ShellWord;
  readonly raw: string;
}

export type RedirectOp =
  | ">"
  | ">>"
  | ">|"
  | "<>"
  | "&>"
  | "&>>"
  | ">&"
  | "<"
  | "<&"
  | "<<"
  | "<<-"
  | "<<<";

export interface ShellRedirect {
  readonly fd: number | null;
  readonly op: RedirectOp;
  readonly target: ShellWord;
  readonly heredocBody?: string;
  readonly heredocQuoted?: boolean;
}

export interface SimpleCommandNode {
  readonly type: "simple";
  readonly assignments: readonly ShellAssignment[];
  readonly words: readonly ShellWord[];
  readonly redirects: readonly ShellRedirect[];
  readonly raw: string;
}

export interface SubshellNode {
  readonly type: "subshell";
  readonly body: CommandListNode;
  readonly redirects: readonly ShellRedirect[];
}

export interface GroupNode {
  readonly type: "group";
  readonly body: CommandListNode;
  readonly redirects: readonly ShellRedirect[];
}

export interface IfNode {
  readonly type: "if";
  readonly branches: readonly {
    readonly condition: CommandListNode;
    readonly body: CommandListNode;
  }[];
  readonly elseBody: CommandListNode | null;
  readonly redirects: readonly ShellRedirect[];
}

export interface LoopNode {
  readonly type: "loop";
  readonly kind: "while" | "until";
  readonly condition: CommandListNode;
  readonly body: CommandListNode;
  readonly redirects: readonly ShellRedirect[];
}

export interface ForNode {
  readonly type: "for";
  readonly variable: string;
  readonly items: readonly ShellWord[];
  readonly body: CommandListNode;
  readonly redirects: readonly ShellRedirect[];
}

export interface CaseNode {
  readonly type: "case";
  readonly subject: ShellWord;
  readonly clauses: readonly {
    readonly patterns: readonly ShellWord[];
    readonly body: CommandListNode;
  }[];
  readonly redirects: readonly ShellRedirect[];
}

interface FunctionDefNode {
  readonly type: "function";
  readonly name: string;
  readonly body: CommandNode;
}

export type CommandNode =
  | SimpleCommandNode
  | SubshellNode
  | GroupNode
  | IfNode
  | LoopNode
  | ForNode
  | CaseNode
  | FunctionDefNode;

export interface PipelineNode {
  readonly negated: boolean;
  readonly commands: readonly CommandNode[];
}

export interface AndOrNode {
  readonly first: PipelineNode;
  readonly rest: readonly { readonly op: "&&" | "||"; readonly pipeline: PipelineNode }[];
}

export interface CommandListNode {
  readonly items: readonly AndOrNode[];
}

export interface ParseShellResult {
  readonly ast: CommandListNode;
  readonly opaque: boolean;
  readonly parseError: string | null;
}

export interface ResolvedArg {
  readonly value: string | null;
  readonly raw: string;
  readonly isStatic: boolean;
  /** For a non-static word: its pieces in order, static text as a string and each dynamic piece as `null`. */
  readonly segments?: readonly (string | null)[];
  /** For a non-static word: its value when every unset `${VAR:-word}` / `${VAR-word}` takes its literal default. */
  readonly defaultValue?: string;
  /** Set when the word is exactly one process substitution `<(...)` or `>(...)`. */
  readonly procsub?: { readonly direction: "<" | ">"; readonly script: string };
  /** Raw assignments that dynamic variables in this word came from (used by the dynamic write-target check). */
  readonly provenance?: string;
  /**
   * Set when the word has an unquoted glob: the pattern (quoted characters as `[c]`), or `null` when
   * part of the word is dynamic. Such a word is not static; `defaultValue` keeps its literal text,
   * which is what bash passes on when nothing matches.
   */
  readonly glob?: { readonly pattern: string | null };
  /**
   * Set when the word comes from an unquoted variable, parameter or command substitution, bound or
   * not: the shell may have split it, so its words are not what the command text shows.
   */
  readonly unquotedExpansion?: boolean;
}

export interface AnalyzedWriteTarget {
  readonly kind: "redirect" | "command" | "inline-code";
  readonly target: string | null;
  readonly raw: string;
  readonly cwd: string;
  readonly cwdUnknown: boolean;
  readonly recursiveRemovalOrMove?: boolean;
  readonly sourceCommand: string;
  readonly interpreter?: string;
  /** Raw assignments of the dynamic variables in a dynamic target, e.g. `F=$(echo .oxlintrc.json)`. */
  readonly provenance?: string;
  /** Glob pattern of a target with an unquoted glob (`.oxlintrc.jso?`); `target` is then `null`. */
  readonly pattern?: string;
  /** Static text the command writes: `echo`/`printf` output, here-doc or here-string, piped echo. */
  readonly content?: string;
}

export interface AnalyzedEnvAssignment {
  readonly name: string;
  readonly value: string | null;
  readonly raw: string;
  readonly source: "prefix" | "env" | "export" | "declare" | "set-a" | "standalone";
}

export interface AnalyzedCommand {
  readonly messageInput?: string;
  readonly packageScriptFound?: boolean;
  readonly name: string;
  readonly rawName: string;
  readonly args: readonly ResolvedArg[];
  readonly rawCommand: string;
  readonly cwd: string;
  readonly cwdUnknown: boolean;
  readonly assignments: readonly AnalyzedEnvAssignment[];
  /** Variables exported earlier in the script (`export NODE_ENV=production; npm ci`). */
  readonly environment?: readonly AnalyzedEnvAssignment[];
  readonly wrappers: readonly string[];
}

export interface OpaqueSegment {
  readonly raw: string;
  readonly reason: string;
  /** Denied outright (row 22) instead of going through the keyword fallback. */
  readonly deny?: boolean;
  /** The depth limit interrupted analysis inside a resolved package script. */
  readonly scriptDepthExceeded?: true;
}

export interface PipeToInterpreter {
  readonly interpreter: string;
  readonly raw: string;
}

export interface WrapperDirectory {
  cwdOverride?: string;
  cwdUnknown?: boolean;
}

/** Mutable sinks a wrapper parser appends to while it strips a wrapper command. */
export interface WrapperCollector {
  readonly extraAssignments: AnalyzedEnvAssignment[];
  readonly nestedScripts: { script: string | null; raw: string }[];
  readonly extraCommands: (WrapperDirectory & { args: readonly ResolvedArg[]; raw: string })[];
}

/** Result of stripping one wrapper: where the wrapped command starts in the wrapper's arguments. */
export interface WrapperStep extends WrapperDirectory {
  readonly nextIndex: number;
  readonly queryOnly?: boolean;
  /** Command the wrapper runs when no command follows (`sudo -s` starts a shell reading stdin). */
  readonly impliedCommand?: string;
}

export interface ShellAnalysis {
  readonly commands: readonly AnalyzedCommand[];
  readonly envAssignments: readonly AnalyzedEnvAssignment[];
  readonly writeTargets: readonly AnalyzedWriteTarget[];
  readonly pipesToInterpreter: readonly PipeToInterpreter[];
  readonly opaqueSegments: readonly OpaqueSegment[];
}

export const MAX_SHELL_DEPTH = 8;
