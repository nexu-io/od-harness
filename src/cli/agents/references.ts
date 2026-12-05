import { BEGIN, END, proseLines } from "./markdown.ts";

const EXTENSION =
  /\.(?:jsonc?|mdx?|tsx?|[mc]ts|jsx?|[mc]js|ya?ml|toml|rules|s?css|html|sh|txt|lock|svg|png)$/i;
const PLACEHOLDER = /[<>{}$…]|\.\.\.|\b(?:path\/to|foo|bar|XXX|YYYY)\b/;
const LOCAL_MACHINE = /^(?:[~/]|[a-z]:[\\/])/i;
const PM_SCRIPT = /^(npm run|pnpm run|yarn run|bun run|pnpm|yarn)\s+([\w:.-]+)/;
const PM_BUILTINS = new Set(
  "install i ci add remove rm exec dlx x run test update up outdated why list ls link pack publish init create audit view info version store approve-builds import rebuild prune dedupe env setup config patch patch-commit start".split(
    " ",
  ),
);
const HARNESS_VOCABULARY = new Set([
  "oxlint-suppressions.json",
  ".harness/size-baseline.json",
  ".harness/config.json",
  ".oxlintrc.json",
  ".eslintignore",
  "knip.json",
  ".jscpd.json",
  ".codex/hooks.json",
  ".agents/hooks.json",
  ".claude/settings.json",
]);
const DOTFILES = new Set([
  ".gitignore",
  ".gitattributes",
  ".node-version",
  ".nvmrc",
  ".npmrc",
  ".editorconfig",
  ".env",
  ".github",
  ".harness",
  ".agents",
  ".claude",
  ".codex",
  ".codex-plugin",
  ".trial",
]);

export interface Reference {
  kind: "path" | "script" | "rule" | "link" | "import";
  target: string;
  value: string;
  line: number;
}

function codeReference(target: string, line: number): Reference | undefined {
  if (target.includes("://") || target.startsWith("www.") || PLACEHOLDER.test(target)) return;
  if (target.startsWith("-") || LOCAL_MACHINE.test(target)) return;
  const script = PM_SCRIPT.exec(target);
  if (script?.[2]) {
    if (
      script[2].startsWith("-") ||
      ((script[1] === "pnpm" || script[1] === "yarn") && PM_BUILTINS.has(script[2]))
    )
      return;
    return { kind: "script", target, value: script[2], line };
  }
  if (/\s|^@|^node:|^[\w.-]+@\d|^(?:origin|upstream)\/|^[A-Z][A-Z0-9_]*\*?$/.test(target)) return;
  if (target === "od/*") return;
  if (/^od\/[a-z0-9-]+$/.test(target)) return { kind: "rule", target, value: target, line };
  if (/^\.[A-Za-z]+$/.test(target) && EXTENSION.test(target)) return;
  if (HARNESS_VOCABULARY.has(target)) return;
  const value = target.replace(/(?::\d+(?:[-:]\d+)*|#[\w-]+)$/, "").replace(/^\.\//, "");
  if (value.includes("/") || EXTENSION.test(value) || DOTFILES.has(value)) {
    return { kind: "path", target, value, line };
  }
}

function explicitReference(
  kind: "link" | "import",
  target: string,
  line: number,
): Reference | undefined {
  if (/^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i.test(target)) return;
  const local = target.split(/[?#]/, 1)[0] ?? "";
  let value = local.replace(/\\([\\()*_[\]<>#? ])/g, "$1");
  try {
    value = decodeURIComponent(value);
  } catch {
    return { kind, target, value, line };
  }
  return { kind, target, value, line };
}

const DESTINATION = /<([^>\n]+)>|((?:\\.|\([^\s()]*\)|[^\s()<>\\])+)/;
const LINK = new RegExp(
  String.raw`\]\(\s*(?:${DESTINATION.source})(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)|^ {0,3}\[[^\]]+\]:\s*(?:${DESTINATION.source})`,
  "g",
);
const CODE = /(?<![\x60\\])(`+)(?!`)(.+?)(?<!`)\1(?!`)/g;
const IMPORT = /(?:^|[\s(])@((?:\\ |[\w./~+-])+)/g;

export function* references(text: string): Generator<Reference> {
  let managed = false;
  let comment = false;
  for (const line of proseLines(text.replace(/^\uFEFF/, ""))) {
    if (BEGIN.test(line.text)) {
      managed = true;
      continue;
    }
    if (END.test(line.text)) {
      managed = false;
      continue;
    }
    if (managed) continue;
    const prose = line.text
      .split(/(<!--|-->)/)
      .map((part) => {
        if (part === "<!--") comment = true;
        const visible = !comment;
        if (part === "-->") comment = false;
        return visible ? part : "";
      })
      .join("");
    const code: Reference[] = [];
    const withoutCode = prose.replace(CODE, (_, _ticks: string, span: string) => {
      const reference = codeReference(span.trim(), line.number);
      if (reference) code.push(reference);
      return "x";
    });
    yield* code;
    const links: Reference[] = [];
    const withoutLinks = withoutCode.replace(
      LINK,
      (_, angle: string, bare: string, refAngle: string, refBare: string) => {
        const target = angle ?? bare ?? refAngle ?? refBare;
        const reference = explicitReference("link", target, line.number);
        if (reference) links.push(reference);
        return "";
      },
    );
    yield* links;
    for (const [, target] of withoutLinks.matchAll(IMPORT)) {
      const value = target?.replace(/\.+$/, "");
      if (!value) continue;
      const reference = explicitReference("import", value, line.number);
      if (reference) yield reference;
    }
  }
}
