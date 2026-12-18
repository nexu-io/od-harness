import type { ResolvedArg } from "../shell/types.ts";
import { parseShell } from "../shell/parser.ts";
import { resolveLongOption } from "../shell/options.ts";
import type { HookEvalContext, RuleVerdict } from "../types.ts";
import { ASSISTANT_IDENTITIES, ATTRIBUTION_LINES } from "./data.ts";
import { makeVerdict } from "./verdict.ts";

function credited(text: string, markers: readonly string[]): boolean {
  return text.split(/[\r\n]/).some((line) => {
    if (
      markers.some((marker) => marker.trim() && line.toLowerCase().includes(marker.toLowerCase()))
    )
      return true;
    if (ATTRIBUTION_LINES.some((pattern) => pattern.test(line)))
      return ASSISTANT_IDENTITIES.test(line) || /(?<![.@/])\bAI\b/i.test(line);
    if (
      /^[^\p{Letter}\p{Number}]*co[- ]authored[- ]by\s*[:=]/iu.test(line) &&
      ASSISTANT_IDENTITIES.test(line)
    )
      return true;
    return false;
  });
}

// Preserve the common multiline -m "$(cat <<'END' ... END)" form without evaluating shell code.
function messageValue(arg: ResolvedArg | undefined): string | null {
  if (!arg) return null;
  if (arg.value !== null) return arg.value;
  if (!arg.raw.startsWith('"$(') || !arg.raw.endsWith(')"')) return null;
  const result = parseShell(arg.raw.slice(3, -2));
  const [item] = result.ast.items;
  const [cmd] = item?.first.commands ?? [];
  if (
    result.opaque ||
    result.ast.items.length !== 1 ||
    !item ||
    item.rest.length ||
    item.first.commands.length !== 1 ||
    cmd?.type !== "simple" ||
    cmd.assignments.length !== 0 ||
    cmd.words.length !== 1 ||
    cmd.words[0]?.raw !== "cat" ||
    cmd.redirects.length !== 1
  )
    return null;
  const [input] = cmd.redirects;
  return input?.heredocQuoted && (input.fd === null || input.fd === 0)
    ? (input.heredocBody ?? null)
    : null;
}

const GIT_FIELDS = [
  "--message",
  "--file",
  "--trailer",
  "--template",
  "--reuse-message",
  "--reedit-message",
  "--fixup",
  "--amend",
];
const PR_FIELDS = ["--title", "--body", "--body-file", "--template"];
// Values can themselves be "--" or look like message flags.
const OTHER_VALUES = {
  pr: [
    "-R",
    "--repo",
    "-a",
    "--assignee",
    "-B",
    "--base",
    "-H",
    "--head",
    "-l",
    "--label",
    "-m",
    "--milestone",
    "-p",
    "--project",
    "-r",
    "--reviewer",
    "--recover",
    "--add-assignee",
    "--remove-assignee",
    "--add-label",
    "--remove-label",
    "--add-project",
    "--remove-project",
    "--add-reviewer",
    "--remove-reviewer",
  ],
  notes: ["--ref", "-s", "--strategy"],
  commit: ["--author", "--date", "--cleanup", "--squash", "--pathspec-from-file"],
};
const MESSAGE_FLAGS = {
  pr: /^-[dfw]*([tbFT])(.*)$/s,
  notes: /^-[ef]*([mFcC])(.*)$/s,
  commit: /^-[aeinoqsvpz]*([mFtcC])(.*)$/s,
};

const SHORT: Record<string, string> = {
  m: "--message",
  F: "--file",
  c: "--reedit-message",
  C: "--reuse-message",
  T: "--template",
  t: "--template",
  b: "--body",
};

// A quoted scalar cannot inject another option when a flag consumes its value.
function singleValue(arg: ResolvedArg | undefined): boolean {
  if (!arg) return false;
  if (/^'[^']*'$/.test(arg.raw)) return true;
  if (
    arg.value !== null &&
    (!arg.raw.includes("$") || (!/[\s*?[]/.test(arg.value) && arg.value !== ""))
  )
    return true;
  return /^"[^"\\`]*"$/.test(arg.raw) && !/\$(?:@|\{[^}]*@)/.test(arg.raw);
}

// --repo="$R" or -R="$R". Without "=", -R"$R" may take the next word when $R is empty.
function quotedOption(raw: string): string | undefined {
  if (/\$(?:@|\{[^}]*@)/.test(raw)) return undefined;
  return /^(--[\w-]+|-[A-Za-z])="[^"\\`]*"$/.exec(raw)?.[1];
}

function readOnlyNotes(args: readonly ResolvedArg[]): boolean {
  let index = 0;
  while (index < args.length) {
    const arg = args[index++];
    if (!arg) return false;
    if (quotedOption(arg.raw) === "--ref") continue;
    const token = arg.value;
    if (!token) return false;
    if (token === "--ref") {
      if (!singleValue(args[index++])) return false;
    } else if (!token.startsWith("--ref="))
      return ["show", "list", "get-ref", "merge", "prune", "remove"].includes(token);
  }
  return false;
}

export function checkMessage(
  kind: "commit" | "notes" | "pr",
  args: readonly ResolvedArg[],
  cwd: string | null,
  stdin: string | undefined,
  ctx: HookEvalContext,
  verdicts: RuleVerdict[],
): void {
  const pr = kind === "pr";
  if (kind === "notes" && readOnlyNotes(args)) return;
  const markers = ctx.config?.attributionMarkers ?? [];
  let amend = false;
  let replaces = false;
  let invalid = false;
  let found = false;
  function inspect(text: string | null | undefined) {
    if (text == null) invalid = true;
    else if (credited(text, markers)) found = true;
  }
  function load(type: "file" | "commit" | "blob", source: string) {
    if (!ctx.readMessage) return; // The stateless API has no filesystem or Git repository.
    inspect(cwd === null ? null : ctx.readMessage(cwd, type, source));
  }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg) continue;
    const token = arg.value;
    if (token === null) {
      const flag = quotedOption(arg.raw);
      if (flag && OTHER_VALUES[kind].includes(flag)) continue;
    }
    if (token === null || !singleValue(arg)) {
      invalid = true;
      continue;
    }
    if (token === "--") break;
    // --separator takes an optional *attached* value. Treat an ambiguous
    // separate "--" conservatively, without hiding a following -m or -F.
    if (kind === "notes" && token.startsWith("--se") && resolveLongOption(token, ["--separator"])) {
      if (token.includes("=")) inspect(token.slice(token.indexOf("=") + 1));
      else if (args[i + 1]?.value === "--") invalid = true;
      continue;
    }
    const other = pr
      ? OTHER_VALUES.pr.includes(token) || /^-[dfw]*[RaBHlmpr]$/.test(token)
      : !token.includes("=") &&
        (OTHER_VALUES[kind].includes(token) ||
          (resolveLongOption(token, [...GIT_FIELDS, ...OTHER_VALUES[kind]]) !== null &&
            resolveLongOption(token, GIT_FIELDS) === null));
    if (other) {
      if (!singleValue(args[++i])) invalid = true;
      continue;
    }
    if (!token.startsWith("-")) continue;
    let option: string | null;
    let attached: string | undefined;
    if (token.startsWith("--")) {
      const name = token.split("=")[0] ?? "";
      option = pr ? (PR_FIELDS.includes(name) ? name : null) : resolveLongOption(name, GIT_FIELDS);
      if (token.includes("=")) attached = token.slice(name.length + 1);
    } else {
      const match = MESSAGE_FLAGS[kind].exec(token);
      if (!match) continue;
      const letter = match[1] ?? "";
      option = pr && letter === "t" ? "--title" : (SHORT[letter] ?? null);
      attached = match[2] || undefined;
    }
    if (!option) continue;
    if (option === "--amend") {
      amend = true;
      continue;
    }
    const valueArg = attached === undefined ? args[++i] : undefined;
    if (valueArg?.value != null && !singleValue(valueArg)) invalid = true;
    const value = attached ?? messageValue(valueArg);
    if (value == null) {
      invalid = true;
      continue;
    }
    if (option === "--fixup") {
      const inherited = /^(?:amend|reword):(.+)$/.exec(value)?.[1];
      if (inherited) load("commit", inherited);
      continue;
    }
    if (option !== "--trailer" && option !== "--template") replaces = true;
    if (option === "--file" || option === "--body-file" || option === "--template") {
      if (value === "-") inspect(stdin);
      else load("file", value);
    } else if (option === "--reuse-message" || option === "--reedit-message") {
      load(kind === "notes" ? "blob" : "commit", value);
    } else inspect(value);
  }
  if (amend && !replaces) load("commit", "HEAD");
  if (found || invalid)
    verdicts.push(
      makeVerdict(
        "message-attribution",
        ctx,
        (found
          ? "Assistant or bot attribution is denied."
          : "Cannot inspect the proposed message.") +
          " Provide a readable message without automated credits. Human co-authors and ordinary tool references are allowed. See docs/hooks.md#message-attribution.",
        { advisory: !pr && !invalid },
      ),
    );
}
