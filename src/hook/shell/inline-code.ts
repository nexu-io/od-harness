// Inline interpreter code (`node -e`, `python -c`, here-docs fed to interpreters): does it write
// files, does it start processes, and which command strings does it pass to them (review I1, I5).
//
// The checks are textual. Code that assembles API names or commands at run time is outside what a
// pre-execution check can see; CI and the A4-1b post-execution checks cover it.

/** File-writing or file-removing APIs across Node, Deno, Bun, Python, Ruby and Perl. */
const WRITE_API_PATTERNS: readonly RegExp[] = [
  /write/i,
  /append/i,
  /\b(?:unlink|rename|rmtree|rmdir|truncate|symlink)/i,
  /\b(?:remove|delete|copy\w*|cp|cpSync|rm|rmSync|move|touch|link|linkSync|chmod|output\w*)\s*\(/,
  /\b(?:shutil|FileUtils)\b/,
  /\bos\.replace\s*\(/,
  /\.replace\(\s*(['"])[^'"]*\1\s*\)/,
  /\bO_(?:WRONLY|RDWR|CREAT|TRUNC|APPEND)\b/,
  // Perl/Ruby/Python `open(..., ">file")`, `open(f, '>', ...)`, `open(p, 'w')`, `mode='a'`.
  /(['"])\s*(?:\+?>{1,2}|\+<)/,
  /\bopen\w*\s*\([^)]*(['"])[rwaxbt+]*[wax+][rwaxbt+]*\1/,
  /\bmode\s*=\s*(['"])[^'"]*[wax+]/,
];

/** APIs that start a process or a shell. */
const EXEC_API_PATTERNS: readonly RegExp[] = [
  /\b(?:system|popen|spawn\w*|exec\w*|fork)\s*\(/,
  /\b(?:system|exec)\s+['"]/,
  /\b(?:subprocess|child_process|Open3)\b/,
  /\bpty\.spawn\b/,
  /\bcommands\.get/,
  /\bIO\.popen\b/,
  /\bDeno\.(?:run|Command)\b/,
  /\bBun\.(?:spawn\w*|\$)/,
  /%x[({[]/,
  /\bqx\s*[({[/]/,
  /`/,
];

export function inlineCodeWrites(code: string): boolean {
  return WRITE_API_PATTERNS.some((re) => re.test(code));
}

export function inlineCodeExecs(code: string): boolean {
  return EXEC_API_PATTERNS.some((re) => re.test(code));
}

const MAX_LITERALS = 32;

/**
 * Command strings inline code may hand to a shell: every quoted string literal, plus each list
 * of string literals joined with spaces (`subprocess.run(['git', 'push', 'origin', 'main'])`).
 */
export function extractInlineCommandStrings(code: string): string[] {
  const literals: string[] = [];
  const re = /(['"`])((?:\\.|(?!\1)[^\\])*)\1/g;
  for (const m of code.matchAll(re)) {
    const body = (m[2] ?? "").replace(/\\(.)/g, "$1");
    if (body.trim() !== "") literals.push(body);
    if (literals.length >= MAX_LITERALS) break;
  }
  // `['git', 'push', ...]` and `'git', ['push', ...]` (spawn-style: program, then argument list)
  const lists =
    /(?:(['"])((?:\\.|(?!\1)[^\\])*)\1\s*,\s*)?\[\s*((?:(['"])(?:\\.|(?!\4)[^\\])*\4\s*,?\s*)+)\]/g;
  for (const m of code.matchAll(lists)) {
    const items = [...(m[3] ?? "").matchAll(/(['"])((?:\\.|(?!\1)[^\\])*)\1/g)].map(
      (x) => x[2] ?? "",
    );
    if (m[2] !== undefined) items.unshift(m[2]);
    if (items.length > 1) literals.push(items.join(" "));
    if (literals.length >= MAX_LITERALS * 2) break;
  }
  return literals;
}

const PYTHON_VALUE_OPTIONS: ReadonlySet<string> = new Set(["-W", "-X", "--check-hash-based-pycs"]);

/**
 * True when the interpreter reads its program from stdin given these arguments, so a here-doc or
 * here-string on the command is program text: `python3 - <<EOF`, `node <<EOF`, `perl <<EOF`.
 */
export function interpreterReadsProgramFromStdin(
  cmdName: string,
  args: readonly (string | null)[],
): boolean {
  const isPython = /^python(?:\d+(?:\.\d+)*)?$/.test(cmdName);
  if (
    !isPython &&
    cmdName !== "node" &&
    cmdName !== "perl" &&
    cmdName !== "ruby" &&
    cmdName !== "bun"
  ) {
    return false;
  }
  for (let i = 0; i < args.length; i++) {
    const v = args[i];
    if (v === null || v === undefined) return false;
    if (v === "-") return true;
    if (v === "--") return i + 1 >= args.length || args[i + 1] === "-";
    if (!v.startsWith("-")) return false;
    // Program given inline or as a module: stdin is data, not program text.
    if (/^-[a-zA-Z]*[cempE]/.test(v) && !v.startsWith("--")) {
      if (isPython ? /^-[a-zA-Z]*[cm]/.test(v) : true) return false;
    }
    if (v === "--eval" || v === "--print" || v.startsWith("--eval=") || v.startsWith("--print=")) {
      return false;
    }
    if (isPython && PYTHON_VALUE_OPTIONS.has(v)) i++;
  }
  return true;
}
