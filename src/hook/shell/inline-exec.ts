import {
  inlineGroup,
  inlineStatement,
  literalInlineMember,
  REGEXP_TOKEN,
  tokenizeInlineCode,
  type InlineToken,
} from "./inline-tokens.ts";

const EXEC_CALLS =
  /^(?:system|popen|spawn(?:Sync|l|le|lp|lpe|v|ve|vp|vpe)?|exec(?:Sync|File|FileSync|l|le|lp|lpe|v|ve|vp|vpe)?|fork|Popen|check_call|check_output|capture2e?|capture3|pipeline(?:_r|_rw|_start|_w)?)$/;
const RUBY_OPEN3_CALLS = /^(?:capture|popen)(?:2e?|3)$/;
const EXEC_MODULE_CALLS = new Map([
  ["subprocess", /^(?:run|call|check_call|check_output|Popen|getoutput|getstatusoutput)$/],
  ["commands", /^get(?:output|statusoutput)$/],
  ["Deno", /^(?:run|Command)$/],
  ["IO", /^popen[234]$/],
  ["Open3", RUBY_OPEN3_CALLS],
]);
const OS_EXEC = /^(?:spawn|exec)([lv])(?:e|p|pe)?$/;
const BARE_EXEC = /^(?:system|spawn|exec)$/;
const RUBY_PIPELINE = /^pipeline(?:_r|_rw|_start|_w)?$/;
const UNPARSED_EXEC =
  /\b(?:system|popen\w*|spawn\w*|exec\w*|fork)\s*\(|\b(?:subprocess|child_process|commands|Open3|Deno|Bun)\b|\b(?:system|exec)\s+['"]/;
const MAX_COMMANDS = 32;

interface InlineCommand {
  readonly script: string | null;
  readonly hint: string;
}

function staticString(arg: readonly InlineToken[] | undefined): string | undefined {
  if (arg?.length !== 1) return undefined;
  const token = arg[0];
  if (token?.text.startsWith("`") && token.literal?.includes("${")) return undefined;
  return token?.literal?.replace(/\\([^])/g, "$1");
}

function argv(arg: readonly InlineToken[] | undefined, python = false): string[] | null {
  if (arg?.[0]?.text !== "[" && !(python && arg?.[0]?.text === "(")) return null;
  const group = inlineGroup(arg, 0);
  if (!group || group.end !== arg.length - 1) return null;
  const values = group.args.map(staticString);
  return values.every((value) => value !== undefined) ? values : null;
}

function argvCommand(values: readonly string[]): InlineCommand {
  return {
    script: values.map((value) => "'" + value.replaceAll("'", "'\\''") + "'").join(" "),
    hint: values.join(" "),
  };
}

function commandArgument(
  args: readonly InlineToken[][],
  name: string,
  code: string,
  interpreter: string,
): InlineCommand | null {
  const operand = args[0];
  if (!operand?.length) return null;
  const python = interpreter.startsWith("python");
  const program = staticString(operand);
  const list = argv(operand, python);
  if (list) return argvCommand(list);
  const options = args[1];
  const operands = name === "Command" ? objectOption(options, "args") : options;
  if (program !== undefined) {
    const argumentList = argv(operands);
    if (argumentList) return argvCommand([program, ...argumentList]);
    if (operands?.[0]?.text === "[") {
      const hint = argumentHint(operands, code)?.hint ?? "";
      return { script: null, hint: `${program} ${hint}` };
    }
    if (
      args.length > 1 &&
      ((interpreter === "ruby" && name !== "popen") ||
        (interpreter === "perl" && BARE_EXEC.test(name)))
    ) {
      return positionalCommand(args, code);
    }
    if (
      !/\s/.test(program) &&
      !/^(?:exec|execSync|system|popen|getoutput|getstatusoutput|capture\w*)$/.test(name)
    ) {
      return argvCommand([program]);
    }
    return { script: program, hint: program };
  }
  if (/^(?:run|spawn|spawnSync)$/.test(name) && operand[0]?.text === "{") {
    const command = objectOption(operand, "cmd");
    const commandList = argv(command);
    return commandList ? argvCommand(commandList) : argumentHint(command ?? operand, code);
  }
  if (operands?.[0]?.text === "[") return argumentHint([...operand, ...operands], code);
  if (args.length > 1 && (interpreter === "ruby" || interpreter === "perl")) {
    return argumentHint(args.flat(), code);
  }
  return argumentHint(operand, code);
}

function objectOption(
  object: readonly InlineToken[] | undefined,
  key: string,
): readonly InlineToken[] | undefined {
  if (object?.[0]?.text !== "{") return undefined;
  return inlineGroup(object, 0)
    ?.args.find((arg) => (arg[0]?.literal ?? arg[0]?.text) === key && arg[1]?.text === ":")
    ?.slice(2);
}

function argumentHint(operand: readonly InlineToken[], code: string): InlineCommand | null {
  const first = operand[0];
  const last = operand.at(-1);
  if (first === undefined || last === undefined) return null;
  return { script: null, hint: code.slice(first.start, last.end) };
}

function positionalCommand(args: readonly InlineToken[][], code: string): InlineCommand | null {
  const values = args.map(staticString);
  return values.every((value) => value !== undefined)
    ? argvCommand(values)
    : argumentHint(args.flat(), code);
}

function keywordArgument(args: readonly InlineToken[][], name: string): InlineToken[] | undefined {
  return args.find((arg) => arg[0]?.text === name && arg[1]?.text === "=")?.slice(2);
}

function pythonOsCommand(
  args: readonly InlineToken[][],
  name: string,
  form: string,
  code: string,
): InlineCommand | null {
  const offset = name.startsWith("spawn") ? 1 : 0;
  const program =
    keywordArgument(args, "file") ?? keywordArgument(args, "path") ?? args[offset] ?? [];
  if (form === "v") {
    const operands =
      keywordArgument(args, "args") ?? keywordArgument(args, "argv") ?? args[offset + 1] ?? [];
    const path = staticString(program);
    const values = argv(operands, true);
    return path !== undefined && values
      ? argvCommand([path, ...values.slice(1)])
      : argumentHint([...program, ...operands], code);
  }
  const end = name.endsWith("e") ? -1 : undefined;
  return positionalCommand([program, ...args.slice(offset + 2, end)], code);
}

function pythonImports(tokens: readonly InlineToken[]): {
  bindings: Map<string, string>;
  starModules: Set<string>;
} {
  const bindings = new Map<string, string>();
  const starModules = new Set<string>();
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]?.text !== "import") continue;
    const statement = inlineStatement(tokens, i + 1);
    if (!statement) continue;
    const module = tokens[i - 2]?.text === "from" ? tokens[i - 1]?.text : undefined;
    const group = statement.args[0];
    const imports = group?.[0]?.text === "(" ? inlineGroup(group, 0)?.args : statement.args;
    for (const [name, as, alias] of imports ?? []) {
      if (!name) continue;
      const local = as?.text === "as" && alias ? alias.text : name.text;
      if (module === "subprocess" || module === "os") {
        if (name.text === "*") starModules.add(module);
        else bindings.set(local, module + "." + name.text);
      } else if (module === undefined && (name.text === "subprocess" || name.text === "os")) {
        bindings.set(local, name.text);
      }
    }
  }
  return { bindings, starModules };
}

function pythonStarOwner(starModules: ReadonlySet<string> | undefined, name: string) {
  if (starModules?.has("subprocess") && EXEC_MODULE_CALLS.get("subprocess")?.test(name)) {
    return "subprocess";
  }
  if (starModules?.has("os") && (OS_EXEC.test(name) || /^(?:system|popen)$/.test(name))) {
    return "os";
  }
  return undefined;
}

function includesOpen3(tokens: readonly InlineToken[]): boolean {
  return tokens.some((token, index) => {
    if (token.text !== "include") return false;
    const start = index + 1;
    const group =
      tokens[start]?.text === "(" ? inlineGroup(tokens, start) : inlineStatement(tokens, start);
    return group?.args.some(
      (arg) =>
        arg.at(-1)?.text === "Open3" &&
        (arg.length === 1 || (arg.length === 3 && arg[0]?.text === ":" && arg[1]?.text === ":")),
    );
  });
}

function callCommands(
  args: readonly InlineToken[][],
  name: string,
  owner: string | undefined,
  code: string,
  interpreter: string,
): (InlineCommand | null)[] {
  if (interpreter.startsWith("python")) {
    const form = owner === "os" ? OS_EXEC.exec(name)?.[1] : undefined;
    if (form) return [pythonOsCommand(args, name, form, code)];
    if (owner === "subprocess" || (owner === "os" && /^(?:system|popen)$/.test(name))) {
      const argumentName = /^(?:run|call|check_call|check_output|Popen)$/.test(name)
        ? "args"
        : "cmd";
      const command = keywordArgument(args, argumentName) ?? args[0];
      return [commandArgument(command ? [command] : [], name, code, interpreter)];
    }
  }
  if (interpreter === "ruby" && RUBY_PIPELINE.test(name)) {
    return args
      .filter((arg) => arg[0]?.text !== "{")
      .map((arg) => commandArgument([arg], name, code, interpreter));
  }
  let operands = args;
  if (interpreter === "ruby") {
    if (operands[0]?.[0]?.text === "{") operands = operands.slice(1);
    const option = operands.findIndex(
      (arg, index) => index > 0 && (arg[0]?.text === "{" || arg[1]?.text === ":"),
    );
    if (option !== -1) operands = operands.slice(0, option);
    const first = operands[0];
    if (
      first?.[0]?.text === "[" &&
      (BARE_EXEC.test(name) || (owner === "Open3" && RUBY_OPEN3_CALLS.test(name)))
    ) {
      const pair = inlineGroup(first, 0);
      const program = pair?.args[0];
      if (program && pair?.args.length === 2 && pair.end === first.length - 1) {
        return [positionalCommand([program, ...operands.slice(1)], code)];
      }
    }
  }
  return [commandArgument(operands, name, code, interpreter)];
}

export function extractInlineCommands(code: string, interpreter: string): InlineCommand[] {
  const tokens = tokenizeInlineCode(code, interpreter);
  const ruby = interpreter === "ruby";
  const perl = interpreter === "perl";
  const python = interpreter.startsWith("python");
  if (tokens === null) {
    return UNPARSED_EXEC.test(code) || ((ruby || perl) && /[%]x|\bqx|`/.test(code))
      ? [{ script: null, hint: code }]
      : [];
  }
  const imports = python ? pythonImports(tokens) : undefined;
  const includedOpen3 = ruby && includesOpen3(tokens);
  const result: InlineCommand[] = [];
  for (let i = 0; i < tokens.length && result.length < MAX_COMMANDS; i++) {
    const token: InlineToken | undefined = tokens[i];
    if (token === undefined) continue;
    const text = token.text;
    const literal: string | undefined = token.literal;
    if ((ruby || perl) && text.startsWith("`") && literal !== undefined) {
      result.push({ script: literal, hint: literal });
      continue;
    }
    const delimiter = tokens[ruby ? i + 2 : i + 1]?.text;
    if ((ruby && text === "%" && tokens[i + 1]?.text === "x") || (perl && text === "qx")) {
      const close =
        delimiter === "{" ? "}" : delimiter === "(" ? ")" : delimiter === "[" ? "]" : delimiter;
      const start = ruby ? i + 2 : i + 1;
      const opener = tokens[start];
      const end = tokens.findIndex((next, index) => index > start && next.text === close);
      if (opener && close && end !== -1) {
        const script = code.slice(opener.end, tokens[end]?.start);
        result.push({ script, hint: script });
        i = end;
        continue;
      }
    }
    if (interpreter === "bun" && text === "$" && tokens[i + 1]?.text.startsWith("`")) {
      const script = staticString(tokens.slice(i + 1, i + 2));
      const hint = script ?? tokens[i + 1]?.literal;
      if (hint !== undefined) result.push({ script: script ?? null, hint });
      continue;
    }
    const indexed: ReturnType<typeof literalInlineMember> =
      ruby || perl ? undefined : literalInlineMember(tokens, i, python);
    const doubleColon = ruby && tokens[i - 1]?.text === ":" && tokens[i - 2]?.text === ":";
    const receiverIndex = indexed?.receiver ?? (doubleColon ? i - 3 : i - 2);
    const member = indexed !== undefined || doubleColon || tokens[i - 1]?.text === ".";
    const receiver = member ? tokens[receiverIndex]?.text : undefined;
    const open = (indexed?.end ?? i) + 1;
    const imported = member ? undefined : imports?.bindings.get(text)?.split(".");
    const owner = member
      ? (imports?.bindings.get(receiver ?? "") ?? receiver)
      : (imported?.[0] ??
        pythonStarOwner(imports?.starModules, text) ??
        (includedOpen3 && RUBY_OPEN3_CALLS.test(text) ? "Open3" : undefined));
    const name = indexed?.name ?? imported?.[1] ?? text;
    if (owner === REGEXP_TOKEN && name === "exec") continue;
    if (!EXEC_CALLS.test(name) && !EXEC_MODULE_CALLS.get(owner ?? "")?.test(name)) continue;
    const parenthesized = tokens[open]?.text === "(";
    const open3Bare =
      ruby &&
      owner === "Open3" &&
      RUBY_OPEN3_CALLS.test(name) &&
      (tokens[open]?.start ?? 0) > token.end;
    const bare =
      (ruby || perl) &&
      (BARE_EXEC.test(name) || open3Bare) &&
      (tokens[open]?.literal !== undefined ||
        /^[{$]/.test(tokens[open]?.text ?? "") ||
        (ruby && tokens[open]?.text === "["));
    if (!parenthesized && !bare) continue;
    const group = parenthesized ? inlineGroup(tokens, open) : inlineStatement(tokens, open);
    const commands = group
      ? callCommands(group.args, name, owner, code, interpreter)
      : [argumentHint(tokens.slice(open + Number(parenthesized)), code)];
    for (const command of commands) {
      if (command) result.push(command);
      if (result.length === MAX_COMMANDS) break;
    }
  }
  return result;
}
