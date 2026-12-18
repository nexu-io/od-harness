// Keyword fallback for commands the parser cannot resolve, and PowerShell idioms (Plan 2.1.6, 2.4.5).
import { findProtectedLiteralMention } from "../paths.ts";
import type { HookEvalContext, RuleVerdict } from "../types.ts";
import { ASK_KEYWORDS, DENY_KEYWORDS } from "./data.ts";
import { makeVerdict } from "./verdict.ts";

/** Check PowerShell-specific destructive/write idioms (Plan 2.4.5). */
export function evaluatePowerShellIdioms(
  rawText: string,
  ctx: HookEvalContext,
  verdicts: RuleVerdict[],
): boolean {
  let matched = false;
  if (
    /\bRemove-Item\b/i.test(rawText) &&
    /(?:-Recurse|-r\b)/i.test(rawText) &&
    /(?:^|\s|['"\\/])\.git(?:['"\\/\s]|$)/i.test(rawText)
  ) {
    verdicts.push(
      makeVerdict(
        "shell-write-protected",
        ctx,
        "PowerShell `Remove-Item -Recurse` targeting `.git` is denied.",
        { opaqueFallback: true },
      ),
    );
    matched = true;
  }
  if (/\b(?:Set-Content|Out-File|Add-Content)\b/i.test(rawText)) {
    const hit = findProtectedLiteralMention(rawText, ctx.config);
    if (hit !== null) {
      verdicts.push(
        makeVerdict(
          "shell-write-protected",
          ctx,
          `PowerShell file write targeting protected path '${hit}' is denied.`,
          { opaqueFallback: true },
        ),
      );
      matched = true;
    }
  }
  return matched;
}

const HARNESS_CLI = String.raw`(?:^|[^\w@.-])(?:od-harness(?:\.(?:cmd|exe|ps1))?|@opendesignai\/harness(?:@\S+|\/dist\/cli\.mjs)?)\s+`;
const ADOPT_WORD = new RegExp(HARNESS_CLI + String.raw`adopt(?:$|[^\w.-])`);
// A substitution or variable anywhere in the subcommand word can expand to `adopt`.
const DYNAMIC_SUBCOMMAND = new RegExp(HARNESS_CLI + "[^\\s;&|]*[$`%!(]");

// Check the entire input because a pipeline can pass a display command's output to a shell.
// Only accept literal arguments. Separators, redirections, substitutions, cmd variable
// expansion and escape operators all keep the conservative keyword fallback.
function isStaticWindowsDisplay(source: string): boolean {
  if (/[^\w \t"'@.:,/\\=+-]/.test(source)) return false;
  const command = source.trimStart();
  return (
    /^(?:pwsh|powershell)(?:\.exe)?\s+(?:-(?:noprofile|nologo|noninteractive)\s+)*-(?:command|c)\s+(?:["']\s*)?(?:write-output|write-host|echo|select-string)\s/i.test(
      command,
    ) || /^cmd(?:\.exe)?\s+(?:\/[ds]\s+)*\/c\s+(?:["']\s*)?(?:echo|findstr)\s/i.test(command)
  );
}

export function evaluateOpaqueKeywordFallback(
  rawText: string,
  reason: string,
  ctx: HookEvalContext,
  verdicts: RuleVerdict[],
  source = "",
): string | null {
  if (evaluatePowerShellIdioms(rawText, ctx, verdicts)) return null;

  const lower = rawText.toLowerCase();
  // Opaque shells can quote either word or run the single-bin package by name.
  const adoption =
    ADOPT_WORD.test(lower.replace(/\\?["'`^]/g, "")) ||
    DYNAMIC_SUBCOMMAND.test(lower.replace(/\\?["'^]/g, ""));
  const keyword =
    adoption && !isStaticWindowsDisplay(source)
      ? "od-harness adopt"
      : DENY_KEYWORDS.find((kw) => lower.includes(kw.toLowerCase()));
  if (keyword) {
    verdicts.push(
      makeVerdict(
        "opaque-deny",
        ctx,
        `Unresolvable shell command (${reason}) matched deny keyword '${keyword}' and was denied.`,
        { opaqueFallback: true },
      ),
    );
    return null;
  }

  for (const kw of ASK_KEYWORDS) {
    if (lower.includes(kw.toLowerCase())) {
      verdicts.push(
        makeVerdict(
          "opaque-ask",
          ctx,
          `Unresolvable shell command (${reason}) matched gated keyword '${kw}'.`,
          { opaqueFallback: true },
        ),
      );
      return null;
    }
  }

  return `Allowed opaque command after keyword check (${reason}).`;
}
