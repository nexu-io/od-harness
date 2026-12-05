import path from "node:path";
import { locateManagedBlock, proseLines } from "./markdown.ts";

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
  includeBytes?: number;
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
  String.raw`((?<!\\)@\[[^[\]]*)?\]\(\s*(?:${DESTINATION.source})(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)|^ {0,3}\[[^\]]+\]:\s*(?:${DESTINATION.source})`,
  "g",
);
const CODE = /(?<![\x60\\])(`+)(?!`)(.+?)(?<!`)\1(?!`)/g;
const IMPORT = /(?:^|[\s(])@((?:\\ |[\w./~+-])+)/g;

export function inRepo(base: string, value: string): string | undefined {
  const target = path.posix.normalize(path.posix.join(base, value)).replace(/\/$/, "");
  return target === ".." || target.startsWith("../") ? undefined : target;
}

export function localTarget(file: string, value: string): string | undefined {
  return value.startsWith("/")
    ? inRepo(".", value.slice(1))
    : inRepo(path.posix.dirname(file), value);
}

export function* references(text: string, skipManaged = false): Generator<Reference> {
  const block = skipManaged ? locateManagedBlock(text).block : undefined;
  for (const line of proseLines(text)) {
    if (block && line.number >= block.line && line.start < block.end) continue;
    const prose = line.number === 1 ? line.text.replace(/^\uFEFF/, "") : line.text;
    const code: Reference[] = [];
    const withoutCode = prose.replace(CODE, (match, _ticks: string, span: string) => {
      const reference = codeReference(span.trim(), line.number);
      if (reference) code.push(reference);
      return "x".repeat(match.length);
    });
    yield* code;
    const links: Reference[] = [];
    const withoutLinks = withoutCode.replace(
      LINK,
      (
        match,
        inline: string,
        angle: string,
        bare: string,
        refAngle: string,
        refBare: string,
        offset: number,
      ) => {
        const target = angle ?? bare ?? refAngle ?? refBare;
        const reference = explicitReference("link", target, line.number);
        if (reference) {
          if (inline)
            reference.includeBytes = Buffer.byteLength(prose.slice(offset, offset + match.length));
          links.push(reference);
        }
        return "x".repeat(match.length);
      },
    );
    yield* links;
    for (const [, target] of withoutLinks.matchAll(IMPORT)) {
      const value = target?.replace(/\.+$/, "");
      if (!value) continue;
      if (!/[/.]/.test(value) && prose.trim() !== `@${target}`) continue;
      const reference = explicitReference("import", value, line.number);
      if (reference) yield { ...reference, includeBytes: Buffer.byteLength(value) + 1 };
    }
  }
}
