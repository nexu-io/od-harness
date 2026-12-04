// The `eslint-comments` plugin as the presets load it: @eslint-community/eslint-plugin-eslint-comments
// with three hardening fixes for Oxlint 1.96.0:
//
// 1. Negative columns: for rule-less directives (`/* eslint-disable */`, `// eslint-disable-next-line`),
//    upstream reports at column -1 so the directive cannot suppress the report. Oxlint turns column -1
//    on line 1 into offset -1 (RangeError, dropping every JS plugin diagnostic) and on later lines
//    places it on the previous line. `clampLoc` rewrites negative start columns to a zero-width
//    location at column 0. Upstream: docs/upstream/oxc-negative-column.md.
// 2. Guard tampering and JS-vs-Rust directive mismatches: Oxlint's Rust side parses directives with
//    Unicode `White_Space` (including U+0085 NEL), splits rules on `,`/whitespace, stops descriptions
//    at `--` or `<ws>-<ws>`, and applies multi-line `disable-line` block comments. Oxlint's JS side
//    uses `\s` (missing U+0085), ignores multi-line `disable-line`, and lets paired same-line
//    directives mask `eslint-comments/no-restricted-disable`. The pre-scan on `no-restricted-disable`
//    throws an unsuppressible error (which Oxlint cannot silence or baseline) when any directive
//    targets a guard (`eslint-comments/*` or `*no-abusive-eslint-disable`), contains U+0085, or
//    uses a multi-line `disable-line`.
//    Upstream: docs/upstream/oxc-directive-nel-whitespace.md, docs/upstream/oxc-multiline-disable-line.md.
// 3. Malformed rule names: upstream passes rule IDs straight to `ignore`, which throws TypeError on
//    empty names (from trailing/leading commas) and RangeError on path-like names (`/`, `./`, `../`,
//    `.`, `..`). Sanitizing directives before upstream runs turns those into clear diagnostics
//    without crashing the plugin or losing other `od/*` reports in the file.
import upstream from "@eslint-community/eslint-plugin-eslint-comments";

interface Position {
  line: number;
  column: number;
}

type Loc = Position | { start: Position; end?: Position | null };

interface CommentToken {
  type: string;
  value: string;
  loc: { start: Position; end: Position };
}

interface DisableDirective {
  type: string;
  node: CommentToken;
  value: string;
  justification: string;
}

interface DisableDirectivesResult {
  problems: unknown[];
  directives: DisableDirective[];
}

interface GuardSourceCode {
  getAllComments(): CommentToken[];
  getDisableDirectives?(): DisableDirectivesResult;
}

interface GuardContext {
  filename?: string;
  options?: unknown[];
  sourceCode?: GuardSourceCode;
  report(descriptor: unknown, ...rest: unknown[]): void;
}

interface UpstreamRuleMeta {
  messages?: Record<string, string>;
  [key: string]: unknown;
}

interface UpstreamRule {
  meta?: UpstreamRuleMeta;
  create(context: object): object;
}

export interface WrappedPlugin {
  meta: { name: string };
  rules: Record<string, UpstreamRule>;
}

export interface ParsedDirective {
  prefix: "eslint" | "oxlint";
  kind: "disable" | "disable-next-line" | "disable-line" | "enable";
  ruleList: string;
  names: string[];
}

// Mirrors Rust's `char::is_whitespace` (`White_Space` property, which includes U+0085 and excludes U+FEFF).
const IS_UNICODE_WS = /^\p{White_Space}$/u;
const TRIM_UNICODE_WS = /^\p{White_Space}+|\p{White_Space}+$/gu;
const DIRECTIVE_LABEL =
  /^\p{White_Space}*(eslint|oxlint)-(disable-next-line|disable-line|disable|enable)(?=\p{White_Space}|$)/u;
// Exact set of strings that make `ignore`'s `checkPath` throw RangeError.
const INVALID_PATH_RULE_NAME = /^(?:[/\\]|\.\.?(?:$|[/\\]))/;

function atColumnZero(position: Position): Position {
  return { line: position.line, column: 0 };
}

/** Moves negative columns to 0; a negative start becomes a zero-width location at column 0. */
export function clampLoc(loc: Loc): Loc {
  if (!("start" in loc)) return loc.column < 0 ? atColumnZero(loc) : loc;
  const { start, end } = loc;
  if (start.column < 0) {
    const at = atColumnZero(start);
    return { start: at, end: at };
  }
  if (end && end.column < 0) return { start, end: start };
  return loc;
}

function clampDescriptor(descriptor: unknown): unknown {
  if (typeof descriptor !== "object" || descriptor === null || !("loc" in descriptor)) {
    return descriptor;
  }
  const { loc } = descriptor as { loc: unknown };
  if (typeof loc !== "object" || loc === null) return descriptor;
  return { ...descriptor, loc: clampLoc(loc as Loc) };
}

/**
 * Parses a comment's inner text the same way Oxlint's Rust side (`disable_directives.rs`) does:
 * leading Unicode whitespace, directive keyword followed by Unicode whitespace or EOL, description
 * cut off at `--` or `<ws>-<ws>`, and rule names split on `,` or Unicode whitespace.
 */
export function parseRustDirective(commentValue: string): ParsedDirective | null {
  const match = DIRECTIVE_LABEL.exec(commentValue);
  if (!match) return null;
  const prefix = match[1] as ParsedDirective["prefix"];
  const kind = match[2] as ParsedDirective["kind"];
  const chars = Array.from(commentValue.slice(match[0].length));
  const names: string[] = [];
  let ruleStart: number | null = null;
  let ruleEnd = chars.length;
  let previous: string | undefined;

  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i] as string;
    const next = chars[i + 1];
    const isDescriptionStart =
      ch === "-" &&
      next !== undefined &&
      (next === "-" ||
        (previous !== undefined && IS_UNICODE_WS.test(previous) && IS_UNICODE_WS.test(next)));
    if (isDescriptionStart) {
      ruleEnd = i;
      break;
    }
    if (ch === "," || IS_UNICODE_WS.test(ch)) {
      if (ruleStart !== null) {
        names.push(chars.slice(ruleStart, i).join(""));
        ruleStart = null;
      }
    } else if (ruleStart === null) {
      ruleStart = i;
    }
    previous = ch;
  }
  if (ruleStart !== null) {
    names.push(chars.slice(ruleStart, ruleEnd).join(""));
  }
  const ruleList = chars.slice(0, ruleEnd).join("").replace(TRIM_UNICODE_WS, "");
  return { prefix, kind, ruleList, names };
}

function isGuardRule(name: string): boolean {
  return (
    name.startsWith("eslint-comments/") ||
    name === "no-abusive-eslint-disable" ||
    name.endsWith("/no-abusive-eslint-disable")
  );
}

/**
 * Throws an unsuppressible error when a file tries to disable a guard or uses a directive form
 * that Oxlint's Rust side applies but its JS side misreads or skips.
 */
function assertNoGuardTampering(context: GuardContext): void {
  const sourceCode = context.sourceCode;
  if (!sourceCode) return;
  const file = context.filename ?? "<unknown>";
  for (const comment of sourceCode.getAllComments()) {
    if (comment.type === "Shebang") continue;
    const parsed = parseRustDirective(comment.value);
    if (!parsed) continue;
    const line = comment.loc.start.line;
    if (parsed.kind !== "enable") {
      const guardName = parsed.names.find(isGuardRule);
      if (guardName) {
        throw new Error(
          `od-harness: ${file}:${line}: inline disable directive targets lint guard '${guardName}', which cannot be disabled. Remove the directive; to exempt a file from a protected rule, add a reviewed 'overrides' entry in the lint config instead.`,
        );
      }
    }
    if (comment.value.includes("\u0085")) {
      throw new Error(
        `od-harness: ${file}:${line}: inline disable directive contains U+0085 (NEL), which Oxlint parses as whitespace while the JS guard does not. Remove the directive or replace U+0085 with regular ASCII spaces.`,
      );
    }
    if (parsed.kind === "disable-line" && comment.loc.start.line !== comment.loc.end.line) {
      throw new Error(
        `od-harness: ${file}:${line}: multi-line '${parsed.prefix}-disable-line' block comment is applied by Oxlint but skipped by the JS guard. Remove the directive or put it on a single line (and use a reviewed 'overrides' entry in the lint config for protected rules).`,
      );
    }
  }
}

function sanitizeDirectiveList(
  directives: DisableDirective[],
  report: (descriptor: unknown) => void,
): DisableDirective[] {
  const sanitized: DisableDirective[] = [];
  for (const directive of directives) {
    if (directive.type === "enable" || !directive.value) {
      sanitized.push(directive);
      continue;
    }
    const parsed = parseRustDirective(directive.node.value);
    const rawList = parsed ? parsed.ruleList : directive.value.trim();
    const names = parsed ? parsed.names : rawList.split(/[\s,]+/u).filter(Boolean);
    if (rawList.startsWith(",") || rawList.endsWith(",")) {
      report({ loc: clampLoc(directive.node.loc), messageId: "emptyRuleName" });
    }
    const valid: string[] = [];
    const invalid: string[] = [];
    for (const name of names) {
      if (INVALID_PATH_RULE_NAME.test(name)) invalid.push(name);
      else valid.push(name);
    }
    for (const ruleId of invalid) {
      report({
        loc: clampLoc(directive.node.loc),
        messageId: "invalidRuleName",
        data: { ruleId },
      });
    }
    if (valid.length === 0 && invalid.length > 0) continue;
    sanitized.push({ ...directive, value: valid.join(", ") });
  }
  return sanitized;
}

/** The rule with `context.report` locations passed through `clampLoc`. */
export function wrapRule(rule: UpstreamRule): UpstreamRule {
  return {
    ...rule,
    create(context) {
      // Oxlint's context is frozen; a derived object overrides `report` and inherits the rest.
      const report = (context as { report(...args: unknown[]): void }).report;
      const derived = Object.create(context, {
        report: {
          value: (descriptor: unknown, ...rest: unknown[]) =>
            report.call(context, clampDescriptor(descriptor), ...rest),
        },
      }) as object;
      return rule.create(derived);
    },
  };
}

function guardNoRestrictedDisable(rule: UpstreamRule): UpstreamRule {
  const wrapped = wrapRule(rule);
  const meta: UpstreamRuleMeta = {
    ...rule.meta,
    messages: {
      ...rule.meta?.messages,
      invalidRuleName:
        "Invalid rule name '{{ruleId}}' in disable directive (must not start with '/', './', or '../', or be '.' or '..'). Remove or fix the rule name.",
      emptyRuleName:
        "Empty rule name in disable directive (leading or trailing comma). Remove the stray comma.",
    },
  };
  return {
    ...wrapped,
    meta,
    create(context) {
      const ctx = context as GuardContext;
      assertNoGuardTampering(ctx);
      if (Array.isArray(ctx.options) && ctx.options.length === 0) return {};
      const sourceCode = ctx.sourceCode;
      if (!sourceCode || typeof sourceCode.getDisableDirectives !== "function") {
        return wrapped.create(context);
      }
      const origGetDisableDirectives = sourceCode.getDisableDirectives.bind(sourceCode);
      const report = (descriptor: unknown): void => {
        ctx.report(clampDescriptor(descriptor));
      };
      const derivedSourceCode = Object.create(sourceCode, {
        getDisableDirectives: {
          value: (): DisableDirectivesResult => {
            const result = origGetDisableDirectives();
            return {
              ...result,
              directives: sanitizeDirectiveList(result.directives, report),
            };
          },
        },
      }) as GuardSourceCode;
      const derivedContext = Object.create(context, {
        sourceCode: { value: derivedSourceCode },
      }) as object;
      return wrapped.create(derivedContext);
    },
  };
}

const plugin: WrappedPlugin = {
  meta: { name: "eslint-comments" },
  rules: Object.fromEntries(
    Object.entries(upstream.rules as unknown as Record<string, UpstreamRule>).map(
      ([name, rule]) => [
        name,
        name === "no-restricted-disable" ? guardNoRestrictedDisable(rule) : wrapRule(rule),
      ],
    ),
  ),
};

export default plugin;
