import { isCaseInsensitivePlatform, joinPaths, matchGlob, resolveRepoRelative } from "../paths.ts";
import { parseGitArgv } from "../shell/git-argv.ts";
import type { AnalyzedCommand, ShellAnalysis } from "../shell/types.ts";
import type { HookEvalContext, RuleVerdict } from "../types.ts";
import { makeVerdict } from "./verdict.ts";

const FORMATS: readonly [string, RegExp][] = [
  ["AWS access key", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ["GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9_]{36,255}|github_pat_[A-Za-z0-9_]{82})\b/],
  ["npm token", /\bnpm_[a-zA-Z0-9]{36}\b/],
  ["PEM private key", /-----BEGIN (?:(?:RSA|EC|DSA|OPENSSH|ENCRYPTED) )?PRIVATE KEY-----/],
  ["Slack token", /\bxox[baprs]-[0-9]{8,15}-(?:[0-9]{8,15}-){1,3}[A-Za-z0-9]{20,64}\b/],
  ["Cloudflare API token", /\bcf[ua]t_[A-Za-z0-9_-]{40,64}(?![A-Za-z0-9_-])/],
  [
    "Cloudflare API token",
    /\b(?:CLOUDFLARE|CF)[_-]?API[_-]?TOKEN["']?\s*[:=]\s*["']?[a-z0-9_-]{40}(?![a-z0-9_-])/i,
  ],
];

function deny(ctx: HookEvalContext, detail: string): RuleVerdict {
  return makeVerdict(
    "plaintext-secret",
    ctx,
    detail +
      " Use a secret reference and stage verified files separately. Only synthetic fixtures may be exempted via hooks.secretIgnorePaths. See docs/hooks.md#plaintext-secrets.",
  );
}

export function checkSecret(file: string, text: string, ctx: HookEvalContext): RuleVerdict | null {
  const insensitive = isCaseInsensitivePlatform(ctx.platform);
  let { relPath } = resolveRepoRelative(file, ctx.cwd, ctx.repoRoot, insensitive);
  // Windows agents may send a DOS short path while the repository root uses
  // long names. Only apply exemptions after the real path resolves inside it.
  if (relPath === null && ctx.platform === "win32" && ctx.resolvePath) {
    relPath = resolveRepoRelative(
      ctx.resolvePath(file, ctx.cwd),
      ctx.cwd,
      ctx.repoRoot,
      true,
    ).relPath;
  }
  if (
    relPath &&
    ctx.config?.secretIgnorePaths?.some((pattern) => matchGlob(relPath, pattern, insensitive))
  )
    return null;
  let first: { index: number; kind: string } | undefined;
  for (const [kind, pattern] of FORMATS) {
    const match = pattern.exec(text);
    if (match && (!first || match.index < first.index)) first = { kind, index: match.index };
  }
  if (!first) return null;
  const name = relPath ?? file;
  const safe = FORMATS.some(([, re]) => re.test(name)) ? "[redacted path]" : JSON.stringify(name);
  let number = 1;
  for (let i = 0; i < first.index; i++) {
    if (text[i] === "\n" || (text[i] === "\r" && text[i + 1] !== "\n")) number++;
  }
  return deny(ctx, `${safe}:${number} — ${first.kind}.`);
}

const adding = (v: string | null | undefined) => v === "add" || v === "stage";

export function checkAdd(
  cmd: AnalyzedCommand,
  analysis: ShellAnalysis,
  ctx: HookEvalContext,
  verdicts: RuleVerdict[],
): void {
  const parsed = parseGitArgv(cmd.args);
  if (
    !adding(cmd.args[parsed.subIndex]?.value) &&
    !(parsed.opaque && cmd.args.some((a) => adding(a.value)))
  )
    return;
  let cwd = cmd.cwd;
  let unknown =
    cmd.cwdUnknown ||
    parsed.opaque ||
    analysis.envAssignments.some((a) =>
      /^GIT_(?:(?:LITERAL|ICASE|GLOB|NOGLOB)_PATHSPECS$|DIR$|WORK_TREE$|INDEX_FILE$|CONFIG)/.test(
        a.name,
      ),
    );
  for (let i = 0; i < parsed.subIndex; i++) {
    const option = cmd.args[i]?.value;
    if (option === "-C") {
      i++;
      continue;
    }
    if (!option?.startsWith("-C") && option !== "--literal-pathspecs" && option !== "--no-pager")
      unknown = true;
  }
  for (const dir of parsed.chdirs) {
    if (dir.value === null) unknown = true;
    else if (dir.value) cwd = joinPaths(cwd, dir.value);
  }
  const paths: string[] = [];
  let options = true;
  let force = false;
  let all = false;
  let dryRun = false;
  let update = false;
  for (const a of cmd.args.slice(parsed.subIndex + 1)) {
    const v = a.value;
    if (v === null) {
      unknown = true;
      continue;
    }
    if (!options || v === "-" || !v.startsWith("-")) {
      paths.push(v);
      continue;
    }
    if (v === "--") {
      options = false;
      continue;
    }
    if (!v.startsWith("--") && !/^-[nfuAipNv]+$/.test(v)) unknown = true;
    if (v === "--update" || v === "--renormalize" || /^-[^-]*u/.test(v)) {
      update = true;
      all = true;
    }
    if (v === "--dry-run" || /^-[^-]*n/.test(v)) {
      dryRun = true;
      continue;
    }
    if (v === "--force" || /^-[^-]*f/.test(v)) force = true;
    if (v === "--all" || /^-[^-]*[Aip]/.test(v) || v === "--interactive" || v === "--patch")
      all = true;
    if (
      v.startsWith("--") &&
      ![
        "--force",
        "--all",
        "--verbose",
        "--sparse",
        "--ignore-errors",
        "--ignore-missing",
        "--update",
        "--intent-to-add",
        "--patch",
        "--interactive",
        "--refresh",
        "--renormalize",
        "--ignore-removal",
        "--no-all",
      ].includes(v)
    )
      unknown = true;
  }
  // The filesystem snapshot precedes the whole call. Never approve a future file on stale data.
  const stale =
    analysis.writeTargets.length > 0 ||
    analysis.commands
      .slice(0, analysis.commands.indexOf(cmd))
      .some(
        (c) => c.name !== "git" || !["status", "add", "stage"].includes(c.args[0]?.value ?? ""),
      );
  const literal = cmd.args.slice(0, parsed.subIndex).some((a) => a.value === "--literal-pathspecs");
  if (!unknown && (dryRun || (!all && !paths.length))) return;
  let hit: RuleVerdict | null = null;
  if (
    unknown ||
    stale ||
    ctx.scanNewFiles?.(cwd, paths, force, literal, update, (file, content) => {
      hit = checkSecret(file, content, ctx);
      return !hit;
    }) === false
  ) {
    verdicts.push(hit ?? deny(ctx, "Cannot inspect new files for plaintext credentials."));
  }
}
