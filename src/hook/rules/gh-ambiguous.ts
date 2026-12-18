// Ambiguous option values for the `gh` policy evaluator (src/hook/rules/gh.ts).
//
// In -t"$T", -X"$M" or --method"$M" the option value is glued to an expansion with no "=".
// When the expansion is empty, pflag reads the bare option and takes the next word as its
// value, so every later word may shift. The evaluator does not model which reading
// applies; a gated invocation with such an option is denied. Both passes here are linear.
import type { ResolvedArg } from "../shell/types.ts";
import { literalPrefix } from "./gh-options.ts";

/** An option name (or a prefix of one, such as -"$X") glued to a dynamic suffix. */
export function isAmbiguousOption(arg: ResolvedArg): boolean {
  return arg.value === null && /^--?[A-Za-z0-9-]*$/.test(literalPrefix(arg));
}

const GET_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const METHOD_OPTION = /^-(?:i*X|-method)(.*)$/s;
const FIELD_OPTION = /^-(?:i*[fF]|-field|-raw-field)(?:$|=|[^-])/;
const DYNAMIC_FIELD = /^-(?:i*[fF]|-field|-raw-field)$/;
const WRITE_OPTIONS = ["--method", "--input", "--field", "--raw-field"];
const ENDPOINT_LIKE = /^[^=\s-][^=\s]*\//;

function isGraphqlPath(word: string): boolean {
  return /(?:^|\/)graphql(?:\?|$)/i.test(word);
}

// -X"$M", and -i"$X", --me"$X" or -"$X", which may spell -X or --method.
function mayNameMethod(prefix: string): boolean {
  if (/^-(?:i*X|-method)$/.test(prefix)) return true;
  if (prefix.startsWith("--")) return WRITE_OPTIONS.some((option) => option.startsWith(prefix));
  return /^-i*$/.test(prefix);
}

/**
 * Whether `gh api` at `args[start..]` may write when some option is ambiguous. Words are
 * not assigned to options: every word that looks like a method or field option counts.
 * It reads with an explicit separate `-X GET`, or without fields, or for a GraphQL query
 * whose static `query=` text is not a mutation and no other word looks like an endpoint.
 */
export function apiMayWrite(args: readonly ResolvedArg[], start: number): boolean {
  let explicitGet = false;
  let fields = false;
  let unreadableQuery = false;
  let graphql = false;
  let restEndpoint = false;
  for (let i = start; i < args.length; i++) {
    const arg = args[i];
    if (!arg) continue;
    const prefix = literalPrefix(arg);
    if (isAmbiguousOption(arg)) {
      if (DYNAMIC_FIELD.test(prefix)) {
        fields = true;
        unreadableQuery = true;
      } else if (mayNameMethod(prefix)) return true;
      continue;
    }
    if (prefix.startsWith("--input")) return true;
    const method = METHOD_OPTION.exec(prefix);
    if (method) {
      if (arg.value === null) return true;
      const attached = method[1] ?? "";
      const value = attached ? attached.replace(/^=/, "") : args[i + 1]?.value;
      if (!value || !GET_METHODS.has(value.toUpperCase())) return true;
      // An attached -XGET may be the value of a preceding option; a separate -X GET
      // would then leave GET as a second endpoint, which gh rejects.
      if (!attached) explicitGet = true;
      continue;
    }
    if (FIELD_OPTION.test(prefix)) fields = true;
    const text = arg.value ?? prefix;
    const query = text.indexOf("query=");
    if (query >= 0) {
      const body = text.slice(query + 6);
      if (arg.value === null || body.startsWith("@") || /\bmutation\b/.test(body))
        unreadableQuery = true;
    }
    if (prefix.startsWith("-")) continue;
    if (isGraphqlPath(text)) graphql = true;
    else if (ENDPOINT_LIKE.test(prefix)) restEndpoint = true;
  }
  if (!fields || explicitGet) return false;
  return !graphql || restEndpoint || unreadableQuery;
}
