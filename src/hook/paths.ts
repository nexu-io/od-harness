// Pure path normalization, glob matching, and protected-file classification (Plan 2.1.1 & 2.1.3).
import type { HookConfig, PathClassification, PlatformKind, ResolvedTargetPath } from "./types.ts";

export const D_CLASS_PATTERNS: readonly string[] = [
  "oxlint-suppressions.json",
  ".harness/size-baseline.json",
  ".codex/hooks.json",
  ".codex/rules/od-harness.rules",
  ".agents/hooks.json",
  ".agents/rules/od-*.md",
  ".agents/skills/od-*/**",
  ".agents/skills/od-*",
  ".claude/skills/od-*/**",
  ".claude/skills/od-*",
  ".git/**",
  ".git",
  "node_modules/@opendesignai/harness/**",
  "node_modules/@opendesignai/harness",
  "**/node_modules/@opendesignai/harness/**",
  "**/node_modules/@opendesignai/harness",
  // pnpm keeps the package itself in its virtual store; `node_modules/@opendesignai/harness` links to it.
  "node_modules/.pnpm/@opendesignai+harness@*/**",
  "node_modules/.pnpm/@opendesignai+harness@*",
  "**/node_modules/.pnpm/@opendesignai+harness@*/**",
  "**/node_modules/.pnpm/@opendesignai+harness@*",
];

export const G_CLASS_PATTERNS: readonly string[] = [
  ".oxlintrc.json",
  ".harness/config.json",
  "knip.json",
  "knip.jsonc",
  "knip.ts",
  "knip.js",
  "knip.mjs",
  "knip.cjs",
  "knip.config.ts",
  "knip.config.js",
  "knip.config.mjs",
  "knip.config.cjs",
  ".knip.json",
  ".knip.jsonc",
  ".github/**",
  ".github",
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "pnpm-workspace.yaml",
  ".gitattributes",
  ".claude/settings.json",
  ".claude/settings.local.json",
  ".agents/plugins/**",
  ".agents/plugins",
  "AGENTS.md",
];

/** Parent directories whose recursive removal/move would destroy D-class files. */
export const D_CLASS_ANCESTOR_DIRS: readonly string[] = [
  ".git",
  ".harness",
  ".codex",
  ".codex/rules",
  ".agents",
  ".agents/rules",
  ".agents/skills",
  ".claude",
  ".claude/skills",
  "node_modules/@opendesignai",
];

/** Literal fragments checked in dynamic redirects, inline scripts, and out-of-repo relative paths. */
export const PROTECTED_LITERAL_FRAGMENTS: readonly string[] = [
  "oxlint-suppressions.json",
  "size-baseline.json",
  ".oxlintrc.json",
  ".harness/config.json",
  ".harness/size-baseline.json",
  ".codex/hooks.json",
  ".codex/rules/od-harness.rules",
  ".agents/hooks.json",
  ".agents/plugins",
  ".agents/rules/od-",
  ".agents/skills/od-",
  ".claude/settings.json",
  ".claude/settings.local.json",
  ".claude/skills/od-",
  ".git/",
  ".gitattributes",
  ".github/",
  "knip.json",
  "knip.jsonc",
  "knip.ts",
  "knip.js",
  "knip.mjs",
  "knip.cjs",
  "knip.config.",
  ".knip.json",
  ".knip.jsonc",
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "pnpm-workspace.yaml",
  "AGENTS.md",
  "node_modules/@opendesignai/harness",
  "@opendesignai+harness",
];

export const MANAGED_BLOCK_BEGIN_MARKER = "od-harness:begin";
export const MANAGED_BLOCK_END_MARKER = "od-harness:end";

export function isCaseInsensitivePlatform(platform?: PlatformKind): boolean {
  return platform === "darwin" || platform === "win32";
}

function isWindowsDrivePath(p: string): boolean {
  return p.length >= 2 && /[A-Za-z]/.test(p[0] ?? "") && p[1] === ":";
}

export function isAbsolutePath(input: string): boolean {
  const s = input.replaceAll("\\", "/");
  return s.startsWith("/") || isWindowsDrivePath(s);
}

/**
 * Pure POSIX-style path normalizer that handles `/` and `\`, Windows drive letters,
 * redundant slashes, `.` and `..` segments without touching the filesystem.
 */
export function normalizePath(input: string): string {
  const replaced = input.replaceAll("\\", "/");
  if (replaced === "") return ".";

  let prefix = "";
  let rest = replaced;
  if (isWindowsDrivePath(rest)) {
    prefix = `${(rest[0] ?? "").toLowerCase()}:/`;
    rest = rest.slice(2).replace(/^\/+/, "");
  } else if (rest.startsWith("/")) {
    prefix = "/";
    rest = rest.replace(/^\/+/, "");
  }

  const stack: string[] = [];
  for (const part of rest.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else if (prefix === "") {
        stack.push("..");
      }
    } else {
      stack.push(part);
    }
  }

  if (prefix !== "") {
    return stack.length === 0 ? prefix : `${prefix}${stack.join("/")}`;
  }
  return stack.length === 0 ? "." : stack.join("/");
}

export function joinPaths(base: string, target: string): string {
  if (isAbsolutePath(target)) return normalizePath(target);
  const normBase = normalizePath(base);
  if (normBase === ".") return normalizePath(target);
  return normalizePath(`${normBase}/${target}`);
}

export function pathBasename(input: string): string {
  const norm = normalizePath(input).replace(/\/+$/, "");
  if (norm === "" || norm === "/") return norm;
  const idx = norm.lastIndexOf("/");
  return idx === -1 ? norm : norm.slice(idx + 1);
}

function normalizeForCompare(p: string, caseInsensitive: boolean): string {
  const norm = normalizePath(p).replace(/\/+$/, "");
  return caseInsensitive ? norm.toLowerCase() : norm;
}

/**
 * Resolve a target path against `cwd` and compute its repo-relative path against `repoRoot`.
 * Assumes `repoRoot` and `cwd` are already realpath-resolved by the caller.
 */
export function resolveRepoRelative(
  targetPath: string,
  cwd: string,
  repoRoot: string,
  caseInsensitive: boolean,
): ResolvedTargetPath {
  const normalizedTarget = joinPaths(cwd, targetPath);
  const basename = pathBasename(normalizedTarget);

  const cmpRoot = normalizeForCompare(repoRoot, caseInsensitive);
  const cmpTarget = normalizeForCompare(normalizedTarget, caseInsensitive);

  if (cmpTarget === cmpRoot) {
    return { normalized: normalizedTarget, relPath: ".", outsideRepo: false, basename };
  }

  const rootWithSlash = cmpRoot === "/" || cmpRoot.endsWith("/") ? cmpRoot : `${cmpRoot}/`;
  if (cmpTarget.startsWith(rootWithSlash)) {
    const cleanRootLen = normalizePath(repoRoot).replace(/\/+$/, "").length;
    const cleanTarget = normalizePath(normalizedTarget).replace(/\/+$/, "");
    const rawRel = cleanTarget.slice(cleanRootLen).replace(/^\/+/, "");
    return {
      normalized: normalizedTarget,
      relPath: rawRel === "" ? "." : rawRel,
      outsideRepo: false,
      basename,
    };
  }

  return { normalized: normalizedTarget, relPath: null, outsideRepo: true, basename };
}

/** Pure glob matcher supporting `*`, `**`, and `?` over normalized `/` paths. */
export function matchGlob(candidate: string, pattern: string, caseInsensitive: boolean): boolean {
  const normPath = normalizePath(candidate).replace(/^\/+/, "").replace(/\/+$/, "");
  const normPat = normalizePath(pattern).replace(/^\/+/, "").replace(/\/+$/, "");

  const pathSegs = (caseInsensitive ? normPath.toLowerCase() : normPath).split("/");
  const patSegs = (caseInsensitive ? normPat.toLowerCase() : normPat).split("/");

  return matchSegments(pathSegs, 0, patSegs, 0);
}

function matchSegments(
  pathSegs: readonly string[],
  pi: number,
  patSegs: readonly string[],
  qi: number,
): boolean {
  if (qi === patSegs.length) return pi === pathSegs.length;
  const pat = patSegs[qi];
  if (pat === "**") {
    if (qi === patSegs.length - 1) return true;
    for (let nextPi = pi; nextPi <= pathSegs.length; nextPi++) {
      if (matchSegments(pathSegs, nextPi, patSegs, qi + 1)) return true;
    }
    return false;
  }
  if (pi === pathSegs.length) return false;
  const seg = pathSegs[pi];
  if (seg === undefined || pat === undefined) return false;
  if (!matchSingleSegment(seg, pat)) return false;
  return matchSegments(pathSegs, pi + 1, patSegs, qi + 1);
}

function matchSingleSegment(segment: string, pattern: string): boolean {
  let si = 0;
  let pi = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (si < segment.length) {
    const pc = pattern[pi];
    if (pc === "?" || pc === segment[si]) {
      si++;
      pi++;
    } else if (pc === "*") {
      starIdx = pi;
      matchIdx = si;
      pi++;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx++;
      si = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === "*") pi++;
  return pi === pattern.length;
}

export interface ClassifyPathOptions {
  readonly caseInsensitive?: boolean;
  /**
   * When classifying `AGENTS.md` for an edit tool, set to `false` if the edit does not touch the
   * managed block. Shell writes default to `true` because shell redirections/commands can overwrite
   * the entire file.
   */
  readonly touchesManagedBlock?: boolean;
  /** Set to `true` for destructive directory operations (`rm -r`, `mv`) to catch parent directories of D-class files. */
  readonly recursiveRemovalOrMove?: boolean;
}

export function classifyProtectedPath(
  relPath: string,
  config?: HookConfig,
  options?: ClassifyPathOptions,
): PathClassification {
  const caseInsensitive = options?.caseInsensitive ?? false;
  const normRel = normalizePath(relPath).replace(/^\.\//, "").replace(/\/+$/, "");

  if (normRel === "" || normRel === "." || normRel.startsWith("..")) {
    return { kind: "none", pattern: null, reason: null };
  }

  for (const pat of D_CLASS_PATTERNS) {
    if (matchGlob(normRel, pat, caseInsensitive)) {
      return {
        kind: "D",
        pattern: pat,
        reason: `Protected file (${normRel}) matches D-class pattern '${pat}' and cannot be modified or deleted by an agent.`,
      };
    }
  }

  if (config?.denyFiles) {
    for (const pat of config.denyFiles) {
      if (matchGlob(normRel, pat, caseInsensitive)) {
        return {
          kind: "D",
          pattern: pat,
          reason: `Protected file (${normRel}) matches repository D-class pattern '${pat}' and cannot be modified or deleted by an agent.`,
        };
      }
    }
  }

  if (options?.recursiveRemovalOrMove) {
    for (const dir of D_CLASS_ANCESTOR_DIRS) {
      if (matchGlob(normRel, dir, caseInsensitive)) {
        return {
          kind: "D",
          pattern: dir,
          reason: `Removing or moving '${normRel}' would destroy protected D-class files under '${dir}'.`,
        };
      }
    }
  }

  for (const pat of G_CLASS_PATTERNS) {
    if (matchGlob(normRel, pat, caseInsensitive)) {
      if (pat === "AGENTS.md" && options?.touchesManagedBlock === false) {
        return { kind: "none", pattern: null, reason: null };
      }
      return {
        kind: "G",
        pattern: pat,
        reason: `Gate file (${normRel}) matches G-class pattern '${pat}'.`,
      };
    }
  }

  if (config?.gateFiles) {
    for (const pat of config.gateFiles) {
      if (matchGlob(normRel, pat, caseInsensitive)) {
        return {
          kind: "G",
          pattern: pat,
          reason: `Gate file (${normRel}) matches repository gateFiles pattern '${pat}'.`,
        };
      }
    }
  }

  return { kind: "none", pattern: null, reason: null };
}

const STANDALONE_DOT_GIT_RE = /(?:^|['"`\s\\/])\.git(?:['"`\s\\/]|$)/;
const FILENAME_CHARACTER = /[\p{L}\p{N}\p{M}_.@+%-]/u;

function hasPathFragment(text: string, fragment: string, prefix = false): boolean {
  for (let at = text.indexOf(fragment); at !== -1; at = text.indexOf(fragment, at + 1)) {
    if (FILENAME_CHARACTER.test(text[at - 1] ?? "")) continue;
    if (
      prefix ||
      fragment.endsWith("/") ||
      !FILENAME_CHARACTER.test(text[at + fragment.length] ?? "")
    ) {
      return true;
    }
  }
  return false;
}

/** Detect literal protected file or directory names inside dynamic text or inline code. */
export function findProtectedLiteralMention(text: string, config?: HookConfig): string | null {
  const lower = text.toLowerCase().replaceAll("\\", "/");
  for (const frag of PROTECTED_LITERAL_FRAGMENTS) {
    if (hasPathFragment(lower, frag.toLowerCase(), frag.endsWith("-") || frag.endsWith(".")))
      return frag;
  }
  if (STANDALONE_DOT_GIT_RE.test(lower)) return ".git";
  for (const pattern of [...(config?.denyFiles ?? []), ...(config?.gateFiles ?? [])]) {
    const normalized = pattern
      .toLowerCase()
      .replaceAll("\\", "/")
      .replace(/^(?:\*\*\/|\.\/|\/)+/, "");
    const fragment = normalized.replace(/[*?]+/g, "").replace(/\/+$/, "");
    if (fragment && hasPathFragment(lower, fragment)) return pattern;
    if (normalized === fragment) continue;
    for (const path of lower.matchAll(/[\p{L}\p{N}\p{M}_.@+%*/?-]+/gu)) {
      for (const suffix of path[0].split("/").map((_, i, parts) => parts.slice(i).join("/"))) {
        if (suffix && matchGlob(suffix, normalized, false)) return pattern;
      }
    }
  }
  return null;
}

/** Returns true if a snippet or overwrite of `AGENTS.md` touches the od-harness managed block. */
export function detectsManagedBlockTouch(
  contentHint?: string,
  fullOverwrite?: boolean,
  explicitOverride?: boolean,
): boolean {
  if (explicitOverride !== undefined) return explicitOverride;
  if (fullOverwrite) return true;
  if (!contentHint) return false;
  return (
    contentHint.includes(MANAGED_BLOCK_BEGIN_MARKER) ||
    contentHint.includes(MANAGED_BLOCK_END_MARKER)
  );
}
