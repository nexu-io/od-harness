import type { AnalyzedCommand, ResolvedArg, ShellAnalysis } from "../shell/types.ts";
import type { HookEvalContext, RuleVerdict } from "../types.ts";
import { makeVerdict } from "./verdict.ts";

const READS = new Set([
  "get",
  "describe",
  "logs",
  "top",
  "explain",
  "api-resources",
  "api-versions",
  "version",
  "cluster-info",
  "events",
  "diff",
  "wait",
  "options",
  "help",
  "completion",
  "kustomize",
]);
const HELM_READS = new Set([
  "get",
  "list",
  "ls",
  "history",
  "status",
  "show",
  "search",
  "version",
  "help",
  "env",
  "lint",
  "template",
  "completion",
]);
const SUBCOMMAND_READS: ReadonlyMap<string, readonly string[]> = new Map([
  ["config", ["current-context", "get-contexts", "get-clusters", "get-users", "view"]],
  ["rollout", ["history", "status"]],
  ["auth", ["can-i", "whoami"]],
]);
const TUNNELS = new Set(["exec", "attach", "debug", "cp", "port-forward", "proxy"]);

// Consume value flags before classifying the verb. Never treat a flag-looking
// operand (for example the value of --prefix) as an authorization.
const GLOBAL_VALUES = new Set([
  "-n",
  "--namespace",
  "-o",
  "--output",
  "--context",
  "--kube-context",
  "--kubeconfig",
  "--cluster",
  "--user",
  "--server",
  "-s",
  "--as",
  "--as-group",
  "--as-uid",
  "--as-user-extra",
  "--cache-dir",
  "--certificate-authority",
  "--client-certificate",
  "--client-key",
  "--request-timeout",
  "--tls-server-name",
  "--token",
  "--v",
  "-v",
  "--vmodule",
  "--kube-apiserver",
  "--kube-token",
  "--kube-ca-file",
  "--kube-as-group",
  "--kube-as-user",
  "--kube-tls-server-name",
  "--qps",
  "--burst-limit",
  "--registry-config",
  "--repository-cache",
  "--repository-config",
  "--profile",
  "--profile-output",
  "--log-flush-frequency",
  "--password",
  "--proxy-url",
  "--username",
  "--kuberc",
  "--color",
  "--colour",
  "--content-cache",
]);
const GLOBAL_SWITCHES = new Set([
  "--debug",
  "--disable-compression",
  "--warnings-as-errors",
  "--match-server-version",
  "--insecure-skip-tls-verify",
  "--kube-insecure-skip-tls-verify",
  "--help",
  "-h",
  "-A",
  "--all-namespaces",
]);
const OVERRIDES = new Set([
  "--kubeconfig",
  "--server",
  "-s",
  "--cluster",
  "--proxy-url",
  "--kube-apiserver",
  "--kuberc",
  "--attach",
  "--leave-stdin-open",
  "--stdin",
  "--tty",
]);
const UNSAFE_ENV = new Set([
  "KUBECONFIG",
  "KUBERC",
  "HELM_KUBEAPISERVER",
  "HELM_KUBECONTEXT",
  "HOME",
  "USERPROFILE",
]);

// Before the verb, shell splitting can turn a flag operand into a new verb.
// Quoted dynamic values are harmless for reads only.
function oneWord(a: ResolvedArg | undefined): boolean {
  if (!a) return false;
  if (!/[$`*?[]/.test(a.raw) && a.value !== null) return true;
  return /^(?:--[\w-]+=)?"[^"\\`]*"$/.test(a.raw) && !/\$(?:@|\{[^}]*@)/.test(a.raw);
}

for (const [group, verbs] of SUBCOMMAND_READS) {
  for (const sub of verbs) READS.add(group + " " + sub);
}

function verbOf(args: readonly ResolvedArg[], helm: boolean): string | null {
  let group: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a || !oneWord(a)) return null;
    // A partial flag like "-n$NS" can take its value in the same word,
    // leaving the next word as the actual verb. Never skip it as an operand.
    if (/[$`]/.test(a.raw) && !/^--[\w-]+=/.test(a.raw)) return null;
    const word = a.value ?? a.segments?.[0];
    if (!word || word === "--") return null;
    if (word.startsWith("-")) {
      const key = word.split("=")[0] ?? "";
      if (GLOBAL_VALUES.has(key)) {
        if (!word.includes("=") && !oneWord(args[++i])) return null;
      } else if (!GLOBAL_SWITCHES.has(key) && !/^-(?:n.+|v\d+)$/.test(word)) return null;
      continue;
    }
    if (a.value === null || word.includes(" ") || /[$`]/.test(a.raw)) return null;
    if (group) return SUBCOMMAND_READS.get(group)?.includes(word) ? group + " " + word : group;
    if (!helm && SUBCOMMAND_READS.has(word)) {
      group = word;
      continue;
    }
    return word;
  }
  return null;
}

function unsafeShortFlag(arg: string): boolean {
  if (!/^-[^-]/.test(arg)) return false;
  for (const c of arg.slice(1)) {
    if ("sit".includes(c)) return true;
    if ("nflovc".includes(c)) break;
  }
  return false;
}

export function denyKubeWrite(ctx: HookEvalContext): RuleVerdict {
  return makeVerdict(
    "kube-write",
    ctx,
    "Kubernetes write denied. Supply one literal --context (Helm: --kube-context) listed in hooks.kubeWriteContexts in .harness/config.json. Remove alternate configuration, endpoint overrides, interactive access and external helpers (including EDITOR for edit). Read-only commands are exempt. See docs/hooks.md#kubernetes-writes.",
  );
}

export function kubeWrite(
  cmd: AnalyzedCommand,
  ctx: HookEvalContext,
  analysis: ShellAnalysis,
  source: string,
): RuleVerdict | null {
  const helm = cmd.name === "helm";
  const verb = verbOf(cmd.args, helm);
  // Some otherwise local read commands can invoke an arbitrary program.
  // Check those escape hatches before granting the read-only exemption.
  if (!verb) return denyKubeWrite(ctx);
  const flags = cmd.args.map((a) => a.value?.split("=")[0]);
  const external = (pattern: RegExp) =>
    analysis.envAssignments.some((a) => pattern.test(a.name)) || pattern.test(source);
  if (helm && (flags.includes("--post-renderer") || flags.includes("--post-renderer-args")))
    return denyKubeWrite(ctx);
  if ((helm && verb === "template") || (!helm && verb === "kustomize")) {
    if (
      cmd.args.some((a) => !a.isStatic || a.glob || /[$`]/.test(a.raw)) ||
      flags.some(
        (flag) =>
          flag === "--enable-alpha-plugins" || flag === "--enable-exec" || flag === "--enable-helm",
      )
    )
      return denyKubeWrite(ctx);
  }
  if (!helm && verb === "diff" && (ctx.externalKubeDiff || external(/\bKUBECTL_EXTERNAL_DIFF\b/i)))
    return denyKubeWrite(ctx);
  if (
    !helm &&
    (verb === "edit" || flags.includes("--edit") || flags.includes("edit-last-applied")) &&
    (ctx.externalKubeEditor || external(/\b(?:KUBE_EDITOR|EDITOR|VISUAL)\b/i))
  )
    return denyKubeWrite(ctx);
  if ((helm ? HELM_READS : READS).has(verb)) return null;
  if (
    (!helm && (TUNNELS.has(verb) || verb === "config")) ||
    ctx.kubeConfigOverride ||
    (helm && ctx.helmOverride) ||
    analysis.envAssignments.some((a) => UNSAFE_ENV.has(a.name.toUpperCase())) ||
    /[$`]|\bunset\b|\b(?:KUBECONFIG|KUBERC|HELM_KUBEAPISERVER|HELM_KUBECONTEXT)\b/i.test(source)
  )
    return denyKubeWrite(ctx);
  const selector = helm ? "--kube-context" : "--context";
  let context: string | undefined;
  for (let i = 0; i < cmd.args.length; i++) {
    const a = cmd.args[i];
    const value = a?.value;
    if (!a || value == null || a.glob || a.procsub || value === "--") return denyKubeWrite(ctx);
    const key = value.split("=")[0] ?? "";
    if (OVERRIDES.has(key) || (!helm && unsafeShortFlag(value))) return denyKubeWrite(ctx);
    if (key !== "--context" && key !== "--kube-context") continue;
    const prev = cmd.args[i - 1]?.value;
    if (
      key !== selector ||
      context !== undefined ||
      (prev?.startsWith("-") &&
        !prev.includes("=") &&
        prev !== "-" &&
        prev !== "--force" &&
        !(helm && prev === "--atomic") &&
        !GLOBAL_SWITCHES.has(prev) &&
        !(helm && prev === "-i") &&
        !/^-[nfol].+/.test(prev))
    )
      return denyKubeWrite(ctx);
    context = value === selector ? (cmd.args[++i]?.value ?? "") : value.slice(selector.length + 1);
    if (!context || context.startsWith("-") || /[?*[\]{}]/.test(context)) return denyKubeWrite(ctx);
  }
  return context && ctx.config?.kubeWriteContexts?.includes(context) ? null : denyKubeWrite(ctx);
}
