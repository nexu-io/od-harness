// The `eslint-comments` plugin as the presets load it: @eslint-community/eslint-plugin-eslint-comments
// with one fix for Oxlint.
//
// For a directive that names no rule (`/* eslint-disable */`, `// eslint-disable-next-line`), the
// upstream rules report at column -1 of the comment's line, so that the report sits before the
// directive and the directive cannot suppress it. ESLint accepts column -1. Oxlint 1.96.0 turns it
// into an offset: on line 1 that throws a RangeError, and the file loses every JS plugin
// diagnostic, all od/* rules included; on later lines the report lands on the previous line.
// This wrapper moves negative columns to column 0 and makes the location zero-width, which Oxlint
// reports on the right line and does not suppress. test/presets.test.ts checks every directive form.
// Upstream: docs/upstream/oxc-negative-column.md.
import upstream from "@eslint-community/eslint-plugin-eslint-comments";

interface Position {
  line: number;
  column: number;
}

type Loc = Position | { start: Position; end?: Position | null };

interface UpstreamRule {
  meta?: unknown;
  create(context: object): object;
}

export interface WrappedPlugin {
  meta: { name: string };
  rules: Record<string, UpstreamRule>;
}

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

const plugin: WrappedPlugin = {
  meta: { name: "eslint-comments" },
  rules: Object.fromEntries(
    Object.entries(upstream.rules as unknown as Record<string, UpstreamRule>).map(
      ([name, rule]) => [name, wrapRule(rule)],
    ),
  ),
};

export default plugin;
