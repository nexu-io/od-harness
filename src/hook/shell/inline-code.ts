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
  /\b(?:remove|copy\w*|cp|cpSync|rm|rmSync|move|touch|link|linkSync|chmod|output\w*)\s*\(/,
  /\b(?:File|Dir)\.delete\b|\bFileUtils\.(?:cp|mv|rm|ln|mkdir|touch|chmod|chown|install|remove|copy|move|safe_unlink)\w*\b/,
  /\bshutil\.(?:chown|make_archive|unpack_archive)\s*\(/,
  /\bos\.replace\s*\(/,
  /\.replace\(\s*(['"])[^'"]*\1\s*\)/,
  /\bO_(?:WRONLY|RDWR|CREAT|TRUNC|APPEND)\b/,
  // Perl/Ruby/Python `open(..., ">file")`, `open(f, '>', ...)`, `open(p, 'w')`, `mode='a'`.
  /(['"])\s*(?:\+?>{1,2}|\+<)/,
  /\bopen\w*\s*\([^)]*(['"])[rwaxbt+]*[wax+][rwaxbt+]*\1/,
  /\bmode\s*=\s*(['"])[^'"]*[wax+]/,
  // Python `fileinput.input(..., inplace=True)`, Perl `$^I` (in-place editing).
  /\binplace\s*=\s*(?:True|1)\b/,
  /\$\^I\b/,
  // `Path(a).replace(Path(b))` / `.replace(target)`: one argument that is not a string literal.
  /\.replace\(\s*[A-Za-z_][\w.]*(?:\s*\([^()]*\))?\s*\)/,
  // `ZipFile(p, 'w')`, `TarFile(...)` and other file objects opened with a write mode.
  /\b\w*File\w*\s*\([^)]*(['"])[rwaxbt+]*[wax+][rwaxbt+]*\1/,
  // Python modules that create or rewrite the file they open.
  /\b(?:shelve|dbm)\.open\s*\(/,
  /\bsqlite3\.connect\s*\(/,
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

/** File-opening calls with a string-literal path: callee, path, and the rest of the arguments. */
const OPEN_CALL =
  /\b([A-Za-z_][\w.]*)(?=\s*\(\s*(['"])((?:\\.|(?!\2)[^\\])*)\2\s*(?:,([^)]*))?\))/g;
const RUBY_OPEN = /\bFile\.(?:new|open)\s+(['"])([^'"]*)\1\s*,\s*([^\s,;]+)/g;
const PERL_SYSOPEN = /\bsysopen\s*\(?\s*[^,;]+,\s*(['"])([^'"]*)\1\s*,\s*([^,);]+)/g;
const READ_ONLY_MODE =
  /^(['"])(?:r[bst]?(?::[\w.-]+(?::[\w.-]+)?)?|sr|br|tr|ru|ur|u|utf-?8|utf-?16\w*|utf-?32\w*|ascii|latin-?1|binary|base64|hex|ucs-?2)\1$/i;

/** True when an argument that selects a mode or flags is a literal read-only value. */
function isReadOnlyMode(arg: string): boolean {
  const v = arg.trim();
  if (v.startsWith("{")) {
    return !/\b(?:flags?|mode|create|truncate)\s*:/.test(v);
  }
  return (
    READ_ONLY_MODE.test(v) || /^(?:0|(?:[\w.]+[.:]{1,2})?O_RDONLY|&:(?:read|readlines))$/.test(v)
  );
}

/**
 * Conservative check for `open*(` / `*File*(` calls whose first argument names a protected path:
 * unless the mode or flags are a literal read-only value, the call counts as a write
 * (`open('oxlint-suppressions.json', m)`, `fs.openSync('.harness/size-baseline.json', 1537)`).
 * `read*` functions count only with a write `flag`.
 */
function opensProtectedForWrite(code: string, isProtected: (path: string) => boolean): boolean {
  for (const m of code.matchAll(OPEN_CALL)) {
    const callee = (m[1] ?? "").slice((m[1] ?? "").lastIndexOf(".") + 1);
    if (!/open|file/i.test(callee) && m[1] !== "File.new") continue;
    if (!isProtected(m[3] ?? "")) continue;
    const rest = m[4] ?? "";
    if (/^read/i.test(callee)) {
      for (const flag of rest.matchAll(/(?:\bflags?|['"]flags?['"])\s*:\s*([^,}]+)/g)) {
        if (!isReadOnlyMode(flag[1] ?? "")) return true;
      }
      continue;
    }
    const all = rest.split(",").map((a) => a.trim());
    // Arguments up to a callback (`(err, fd) => ...`, `function (...)`), which is not a mode.
    const callback = all.findIndex((a) => a.startsWith("(") || /^(?:async\s+)?function\b/.test(a));
    const args = (callback === -1 ? all : all.slice(0, callback)).filter((a) => a !== "");
    const keyword = args.find((a) => /^(?:mode|flags?)\s*[=:]/.test(a));
    const positional = args.find((a) => !/^\w+\s*[=:]/.test(a));
    const mode = keyword ? keyword.replace(/^\w+\s*[=:]\s*/, "") : positional;
    if (mode !== undefined && !isReadOnlyMode(mode)) return true;
  }
  for (const call of code.matchAll(RUBY_OPEN)) {
    if (isProtected(call[2] ?? "") && !isReadOnlyMode(call[3] ?? "")) return true;
  }
  for (const call of code.matchAll(PERL_SYSOPEN)) {
    if (isProtected(call[2] ?? "") && !isReadOnlyMode(call[3] ?? "")) return true;
  }
  return false;
}

function writesNamedFile(code: string, isProtected: (path: string) => boolean): boolean {
  for (const match of code.matchAll(
    /\bfileinput\.(?:input|FileInput)\(\s*([^,]+),\s*(?:True|1)\b/g,
  )) {
    if (isProtected(match[1] ?? "")) return true;
  }
  for (const match of code.matchAll(
    /\blogging\.basicConfig\([^)]*?\bfilename\s*=\s*(['"])([^'"]*)\1/g,
  )) {
    if (isProtected(match[2] ?? "")) return true;
  }
  for (const match of code.matchAll(/\b(copy|move)\s+(['"])([^'"]*)\2\s*,\s*(['"])([^'"]*)\4/g)) {
    if (isProtected(match[5] ?? "") || (match[1] === "move" && isProtected(match[3] ?? "")))
      return true;
  }
  return false;
}

/**
 * True when inline code calls a file-writing API. `isProtected` enables the conservative check for
 * opening a protected path with a mode that is not a literal read-only value.
 */
export function inlineCodeWrites(code: string, isProtected?: (path: string) => boolean): boolean {
  if (WRITE_API_PATTERNS.some((re) => re.test(code))) return true;
  return (
    isProtected !== undefined &&
    (opensProtectedForWrite(code, isProtected) || writesNamedFile(code, isProtected))
  );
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
