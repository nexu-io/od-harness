import { inlineGroup, tokenizeInlineCode, type InlineToken } from "./inline-tokens.ts";

const EXEC_CALLS =
  /^(?:system|popen|spawn(?:Sync|l|le|lp|lpe|v|ve|vp|vpe)?|exec(?:Sync|File|FileSync|l|le|lp|lpe|v|ve|vp|vpe)?|fork|Popen|check_call|check_output|capture2e?|capture3|pipeline(?:_r|_rw|_start|_w)?)$/;
const EXEC_MODULE_CALLS: Readonly<Record<string, RegExp>> = {
  subprocess: /^(?:run|call|getoutput|getstatusoutput)$/,
  commands: /^get(?:output|statusoutput)$/,
  Deno: /^(?:run|Command)$/,
  IO: /^popen[234]$/,
};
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

function argv(arg: readonly InlineToken[] | undefined): string[] | null {
  if (arg?.[0]?.text !== "[") return null;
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
): InlineCommand | null {
  const operand = args[0];
  if (!operand?.length) return null;
  const program = staticString(operand);
  const list = argv(operand);
  if (list) return argvCommand(list);
  if (program !== undefined) {
    const options = args[1];
    const operands = name === "Command" ? objectOption(options, "args") : options;
    const argumentList = argv(operands);
    if (argumentList) return argvCommand([program, ...argumentList]);
    if (operands?.[0]?.text === "[") {
      const hint = argumentHint(operands, code)?.hint ?? "";
      return { script: null, hint: `${program} ${hint}` };
    }
    if (name === "system" || name === "exec") {
      const positional = args.map(staticString);
      if (positional.length > 1 && positional.every((value) => value !== undefined)) {
        return argvCommand(positional);
      }
    }
    if (
      !/\s/.test(program) &&
      !/^(?:exec|execSync|system|popen|getoutput|getstatusoutput|capture\w*)$/.test(name)
    ) {
      return argvCommand([program]);
    }
    return { script: program, hint: program };
  }
  if (name === "run" && operand[0]?.text === "{") {
    const command = objectOption(operand, "cmd");
    const commandList = argv(command);
    return commandList ? argvCommand(commandList) : command ? argumentHint(command, code) : null;
  }
  return argumentHint(operand, code);
}

function objectOption(
  object: readonly InlineToken[] | undefined,
  key: string,
): readonly InlineToken[] | undefined {
  if (object?.[0]?.text !== "{") return undefined;
  return inlineGroup(object, 0)
    ?.args.find((arg) => arg[0]?.text === key && arg[1]?.text === ":")
    ?.slice(2);
}

function argumentHint(operand: readonly InlineToken[], code: string): InlineCommand | null {
  const first = operand[0];
  const last = operand.at(-1);
  if (first === undefined || last === undefined) return null;
  return { script: null, hint: code.slice(first.start, last.end) };
}

export function extractInlineCommands(code: string, interpreter: string): InlineCommand[] {
  const tokens = tokenizeInlineCode(code, interpreter);
  const ruby = interpreter === "ruby";
  const perl = interpreter === "perl";
  const result: InlineCommand[] = [];
  for (let i = 0; i < tokens.length && result.length < MAX_COMMANDS; i++) {
    const token = tokens[i];
    if (token === undefined) continue;
    const { text, literal } = token;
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
    const owner = tokens[i - 1]?.text === "." ? tokens[i - 2]?.text : undefined;
    if (interpreter === "bun" && text === "$" && tokens[i + 1]?.text.startsWith("`")) {
      const script = staticString(tokens.slice(i + 1, i + 2));
      const hint = script ?? tokens[i + 1]?.literal;
      if (hint !== undefined) result.push({ script: script ?? null, hint });
      continue;
    }
    if (owner === "/" && text === "exec") continue;
    if (!EXEC_CALLS.test(text) && !EXEC_MODULE_CALLS[owner ?? ""]?.test(text)) continue;
    if (tokens[i + 1]?.text === "(") {
      const group = inlineGroup(tokens, i + 1);
      const command = group && commandArgument(group.args, text, code);
      if (command) result.push(command);
    } else if ((ruby || perl) && (text === "system" || text === "exec")) {
      const command = commandArgument([tokens.slice(i + 1, i + 2)], text, code);
      if (tokens[i + 1]?.literal !== undefined && command) result.push(command);
    }
  }
  return result;
}
