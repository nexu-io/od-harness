import { realpathSync } from "node:fs";
import path from "node:path";
import type { RuleContext } from "../types.ts";

function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

const realCache = new Map<string, string>();
function real(p: string): string {
  let cached = realCache.get(p);
  if (cached === undefined) {
    try {
      cached = realpathSync(p);
    } catch {
      cached = p;
    }
    realCache.set(p, cached);
  }
  return cached;
}

/**
 * Path of the linted file relative to the working directory the linter was started in (the
 * repository root in CI and hooks), with forward slashes. Both linters report absolute paths, but
 * one of them may have resolved symlinks (for example /tmp → /private/tmp on macOS).
 */
export function repoRelativePath(context: RuleContext): string {
  const cwd = context.cwd;
  const file = path.isAbsolute(context.filename)
    ? context.filename
    : path.join(cwd, context.filename);
  let rel = path.relative(cwd, file);
  if (rel.startsWith("..")) rel = path.relative(real(cwd), real(file));
  return toPosix(rel);
}

/**
 * Compile repo-relative path patterns. Supported forms:
 * - `dir/` — the directory and everything below it;
 * - globs with `**` (any depth), `*` (one segment) and `?`; `dir/**` also matches `dir` itself;
 * - anything else is an exact path.
 */
export function compilePathPatterns(patterns: readonly string[]): (rel: string) => boolean {
  const regexes = patterns.map(patternToRegExp);
  return (rel) => regexes.some((re) => re.test(rel));
}

function patternToRegExp(pattern: string): RegExp {
  const glob = pattern.endsWith("/") ? `${pattern}**` : pattern;
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i] as string;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        const slashAfter = glob[i + 2] === "/";
        const atEnd = i + 2 === glob.length;
        if (atEnd && out.endsWith("/")) {
          out = `${out.slice(0, -1)}(?:/.*)?`;
        } else {
          out += slashAfter ? "(?:.*/)?" : ".*";
        }
        i += slashAfter ? 2 : 1;
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${out}$`);
}
