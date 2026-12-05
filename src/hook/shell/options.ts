// Long-option matching shared by the wrapper stripper and the rule evaluators.
//
// git (parse-options), GNU getopt_long and most CLIs accept any unambiguous prefix of a long option:
// `git push --m` is `--mirror`, `git reset --h` is `--hard`. A tool rejects an ambiguous prefix, so
// treating "is a prefix of a dangerous option" as that option is safe: the stricter reading only
// matters for commands the tool would refuse to run anyway.

/** Split `--name=value` into its name and value; `value` is `null` without `=`. */
function splitLongOption(token: string): {
  readonly name: string;
  readonly value: string | null;
} {
  const eq = token.indexOf("=");
  return eq === -1
    ? { name: token, value: null }
    : { name: token.slice(0, eq), value: token.slice(eq + 1) };
}

/**
 * Resolve `token` (`--x` or `--x=v`) against the candidate long options it may abbreviate.
 * Returns the first candidate the token names exactly or abbreviates, or `null`.
 */
export function resolveLongOption(token: string, candidates: readonly string[]): string | null {
  if (!token.startsWith("--") || token.length < 3) return null;
  const { name } = splitLongOption(token);
  if (name.length < 3) return null;
  for (const candidate of candidates) {
    if (candidate === name) return candidate;
  }
  for (const candidate of candidates) {
    if (candidate.startsWith(name)) return candidate;
  }
  return null;
}

/** True when `token` names or abbreviates the long option `option` (with or without `=value`). */
export function isLongOption(token: string | null | undefined, option: string): boolean {
  if (!token) return false;
  return resolveLongOption(token, [option]) === option;
}
