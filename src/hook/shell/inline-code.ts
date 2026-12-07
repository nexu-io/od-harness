import { isAbsolutePath } from "../paths.ts";
import {
  inlineGroup,
  literalInlineMember,
  tokenizeInlineCode,
  type InlineToken,
} from "./inline-tokens.ts";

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

/** File-opening calls with a string-literal path: callee, path, and the rest of the arguments. */
const OPEN_CALL =
  /\b([A-Za-z_][\w.]*)(?=\s*\(\s*(?:(?:file|filename|path)\s*=\s*)?(['"])((?:\\.|(?!\2)[^\\])*)\2\s*(?:,([^)]*))?\))/g;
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
  if (isProtected === undefined) return false;
  if (opensProtectedForWrite(code, isProtected) || writesNamedFile(code, isProtected)) return true;
  const tokens = /\bPath\s*\(/.test(code) ? tokenizeInlineCode(code, "python") : null;
  return tokens !== null && opensProtectedPathForWrite(tokens, isProtected);
}

const NODE_WRITES = /^(?:writeFile(?:Sync)?|appendFile(?:Sync)?|createWriteStream)$/;
const PATH_METHODS = /^(?:read_bytes|read_text|write_bytes|write_text)$/;
const IDENTIFIER = /^[A-Za-z_]\w*$/;
const CHANGE_DIRECTORY = /^f?chdir$/;
const FILE_WRITE_METHOD = /^(?:write|writelines)$/;

function literalPath(arg: readonly InlineToken[] | undefined): string | undefined {
  const token = arg?.length === 1 ? arg[0] : undefined;
  if (token?.literal === undefined || /^[`]/.test(token.text) || token.literal.includes("\\")) {
    return undefined;
  }
  return token.literal;
}

function pathConstructor(tokens: readonly InlineToken[], index: number): string | undefined {
  const start =
    tokens[index]?.text === "pathlib" && tokens[index + 1]?.text === "." ? index + 2 : index;
  if (tokens[start]?.text !== "Path" || tokens[start + 1]?.text !== "(") return undefined;
  const group = inlineGroup(tokens, start + 1);
  return group?.args.length === 1 && group.end === tokens.length - 1
    ? literalPath(group.args[0])
    : undefined;
}

function pythonKeyword(arg: readonly InlineToken[] | undefined): string | undefined {
  const name = arg?.[0]?.text;
  return name && IDENTIFIER.test(name) && arg?.[1]?.text === "=" && arg[2]?.text !== "="
    ? name
    : undefined;
}

function opensProtectedPathForWrite(
  tokens: readonly InlineToken[],
  isProtected: (path: string) => boolean,
): boolean {
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]?.text !== "Path") continue;
    const constructor = inlineGroup(tokens, i + 1);
    const path = constructor?.args.length === 1 ? literalPath(constructor.args[0]) : undefined;
    if (constructor === null || path === undefined || !isProtected(path)) continue;
    const end = constructor.end;
    if (tokens[end + 1]?.text !== "." || tokens[end + 2]?.text !== "open") continue;
    const call = inlineGroup(tokens, end + 3);
    const positional = call?.args[0];
    const mode =
      call?.args.find((arg) => pythonKeyword(arg) === "mode")?.slice(2) ??
      (pythonKeyword(positional) === undefined ? positional : undefined);
    if (mode !== undefined && !READ_ONLY_MODE.test(`'${literalPath(mode) ?? ""}'`)) return true;
  }
  return false;
}

function boundPythonPath(
  code: string,
  tokens: readonly InlineToken[],
  name: string,
  pathObject: boolean,
): string | undefined {
  let path: string | undefined;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token?.text !== name) continue;
    if (
      tokens[i + 1]?.text === "=" &&
      (token.start === 0 || /[\n;]/.test(code[token.start - 1] ?? ""))
    ) {
      let end = i + 2;
      while (end < tokens.length && !/^[;\r\n]+$/.test(tokens[end]?.text ?? "")) end++;
      const value = tokens.slice(i + 2, end);
      if (path !== undefined) return undefined;
      path =
        pathObject && value.at(-1)?.text === ")" ? pathConstructor(value, 0) : literalPath(value);
      if (path === undefined) return undefined;
    } else if (pathObject) {
      if (tokens[i + 1]?.text !== "." || !PATH_METHODS.test(tokens[i + 2]?.text ?? ""))
        return undefined;
    } else if (tokens[i - 2]?.text !== "open" || tokens[i - 1]?.text !== "(") {
      return undefined;
    }
  }
  return path;
}

function fileArgument(
  code: string,
  tokens: readonly InlineToken[],
  arg: readonly InlineToken[] | undefined,
): string | undefined {
  const direct = literalPath(arg);
  const name = arg?.length === 1 ? arg[0]?.text : undefined;
  return (
    direct ??
    (name && IDENTIFIER.test(name) ? boundPythonPath(code, tokens, name, false) : undefined)
  );
}

function pythonContextWrites(tokens: readonly InlineToken[], alias: number): number[] {
  const name = tokens[alias]?.text ?? "";
  if (
    tokens[alias - 1]?.text !== "as" ||
    !IDENTIFIER.test(name) ||
    tokens[alias + 1]?.text !== ":"
  ) {
    return [];
  }
  const writes: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (i === alias || tokens[i]?.text !== name) continue;
    if (
      i < alias ||
      tokens[i - 1]?.text === "." ||
      tokens[i + 1]?.text !== "." ||
      !FILE_WRITE_METHOD.test(tokens[i + 2]?.text ?? "") ||
      tokens[i + 3]?.text !== "("
    ) {
      return [];
    }
    writes.push(i + 2);
  }
  return writes;
}

export function literalInlineWriteTargets(
  code: string,
  interpreter: string,
  isProtected: (path: string) => boolean,
): string[] | null {
  const python = interpreter.startsWith("python");
  if (!python && interpreter !== "node" && interpreter !== "bun" && interpreter !== "deno")
    return null;
  const tokens = tokenizeInlineCode(code, interpreter);
  if (tokens === null) return null;
  const modeled = new Set<number>();
  const pathReceivers = new Map<number, string>();
  const targets: string[] = [];
  const firstStatement = tokens.findIndex((token) => !/^[\r\n]+$/.test(token.text));
  let cwdMayChange = false;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;
    const { text } = token;
    cwdMayChange ||= CHANGE_DIRECTORY.test(literalInlineMember(tokens, i, python)?.name ?? text);
    if (tokens[i + 1]?.text !== "(") continue;
    if (/^(?:eval|exec)$/.test(text)) return null;
    if (python && text === "Path") {
      const group = inlineGroup(tokens, i + 1);
      const path = group?.args.length === 1 ? literalPath(group.args[0]) : undefined;
      if (group && path !== undefined) pathReceivers.set(group.end, path);
    }
    if (python && text === "open") {
      const group = inlineGroup(tokens, i + 1);
      if (!group || (tokens[i - 1]?.text === "." && tokens[i - 2]?.text !== "io")) continue;
      const keywordMode = group.args.find((arg) => pythonKeyword(arg) === "mode");
      if (
        group.args.length > 7 ||
        group.args.some(([arg]) => arg?.text === "opener" || arg?.text === "*")
      ) {
        return null;
      }
      const second = group.args[1];
      const positionalMode = pythonKeyword(second) === undefined ? second : undefined;
      const mode = keywordMode?.slice(2) ?? positionalMode;
      const literalMode = literalPath(mode) !== undefined;
      const writes = mode !== undefined && !isReadOnlyMode(mode.map((part) => part.text).join(""));
      const chained =
        tokens[group.end + 1]?.text === "." &&
        FILE_WRITE_METHOD.test(tokens[group.end + 2]?.text ?? "");
      const contextWrites =
        firstStatement === i - 1 &&
        tokens[firstStatement]?.text === "with" &&
        literalMode &&
        group.args
          .slice(1)
          .every((arg) => arg === positionalMode || pythonKeyword(arg) !== undefined)
          ? pythonContextWrites(tokens, group.end + 2)
          : [];
      if (!writes && !chained && contextWrites.length === 0) continue;
      const path = fileArgument(code, tokens, group.args[0]);
      if (path === undefined) return null;
      targets.push(path);
      modeled.add(i);
      if (literalMode && keywordMode?.[0]) modeled.add(tokens.indexOf(keywordMode[0], i + 2));
      if (chained) modeled.add(group.end + 2);
      for (const write of contextWrites) modeled.add(write);
    } else if (python && /^(?:write_text|write_bytes)$/.test(text)) {
      const receiver = tokens[i - 2]?.text ?? "";
      const path =
        pathReceivers.get(i - 2) ??
        (IDENTIFIER.test(receiver) ? boundPythonPath(code, tokens, receiver, true) : undefined);
      if (path === undefined) return null;
      targets.push(path);
      modeled.add(i);
    } else if (!python && NODE_WRITES.test(text)) {
      const group = inlineGroup(tokens, i + 1);
      const path = literalPath(group?.args[0]);
      if (path === undefined) return null;
      targets.push(path);
      modeled.add(i);
    }
  }

  if (targets.length === 0 || (cwdMayChange && targets.some((path) => !isAbsolutePath(path))))
    return null;
  // Keep the existing fallback when any other file-writing idiom remains in the script.
  const remaining = tokens.map((token, i) => (modeled.has(i) ? "_" : token.text)).join(" ");
  const syntax = tokens
    .map((token, i) => {
      if (modeled.has(i)) return "_";
      if (token.literal === undefined || /^[rwaxbt+]+$|^\s*(?:\+?>|\+<)/.test(token.literal))
        return token.text;
      return "''";
    })
    .join(" ");
  return WRITE_API_PATTERNS.some((re) => re.test(syntax)) ||
    opensProtectedForWrite(remaining.replace(/\s+\.\s+/g, "."), isProtected) ||
    (python && opensProtectedPathForWrite(tokens, isProtected)) ||
    writesNamedFile(code, isProtected)
    ? null
    : targets;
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
