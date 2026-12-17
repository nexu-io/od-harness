import { isProtectedTag } from "../rules/data.ts";
import { type PushTargetInfo } from "../types.ts";
import { configEntries } from "./git-config.ts";
import type { HookIO } from "./io.ts";

const HEADS = "refs/heads/";
const TAGS = "refs/tags/";

/**
 * Git reads that the push checks of one pre-tool decision share. The hook decides before the
 * command runs, so the repository does not change in between. pushTargets and followedTags both
 * need the work tree check, the branch and the config of the same directory, and each Git process
 * costs 50-250 ms on a busy Windows machine. Create one per decision, never across a change.
 */
export interface PushReads {
  readonly io: HookIO;
  readonly cache: Map<string, unknown>;
}

export function pushReads(io: HookIO): PushReads {
  return { io, cache: new Map() };
}

function once<T>(reads: PushReads, key: readonly string[], read: () => T): T {
  const id = JSON.stringify(key);
  if (reads.cache.has(id)) return reads.cache.get(id) as T;
  const value = read();
  reads.cache.set(id, value);
  return value;
}

function invalid(read: string): never {
  throw new Error(`Invalid Git ${read} output while checking push targets`);
}

function lines(output: string | null, read: string): string[] {
  if (output === "") return [];
  if (!output?.endsWith("\n") || /[\r\0]/.test(output)) invalid(read);
  const records = output.slice(0, -1).split("\n");
  if (records.includes("")) invalid(read);
  return records;
}

function single(output: string | null, read: string): string {
  const records = lines(output, read);
  if (records.length !== 1 || !records[0]) invalid(read);
  return records[0];
}

// Apply git check-ref-format's full-ref rules without a Git process per advertised tag.
function validRef(ref: string, prefix: string): boolean {
  return (
    ref.startsWith(prefix) &&
    !ref.endsWith(".") &&
    !ref.includes("..") &&
    !ref.includes("@{") &&
    !/[~^:?*[\\]/.test(ref) &&
    !/[\p{Cc} \uFFFD]/u.test(ref) &&
    ref.split("/").every((part) => part && !part.startsWith(".") && !part.endsWith(".lock"))
  );
}

function validOid(value: string): boolean {
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value) && !/^0+$/.test(value);
}

function tagRefs(output: string | null, remote = false): Set<string> {
  const read = remote ? "ls-remote" : "for-each-ref";
  const refs = new Set<string>();
  for (const record of lines(output, read)) {
    const [field, ref, extra] = record.split("\t");
    if (!field || !ref || extra !== undefined || !validRef(ref, TAGS + "v")) invalid(read);
    if (remote ? !validOid(field) : !["tag", "commit", "tree", "blob"].includes(field))
      invalid(read);
    if ((remote || field === "tag") && isProtectedTag(ref)) refs.add(ref);
  }
  return refs;
}

function checkRepository(reads: PushReads, cwd: string): void {
  once(reads, ["inside", cwd], () => {
    // Both answers indicate a repository. A bare repository can also push.
    const output = reads.io.git(cwd, ["rev-parse", "--is-inside-work-tree"]);
    if (output !== "true\n" && output !== "false\n") invalid("rev-parse");
  });
}

function currentBranch(reads: PushReads, cwd: string): string | undefined {
  return once(reads, ["branch", cwd], () => {
    const output = reads.io.git(cwd, ["symbolic-ref", "--quiet", "HEAD"], 1);
    if (output === null) return undefined; // Detached HEAD.
    const ref = single(output, "symbolic-ref");
    if (!validRef(ref, HEADS)) invalid("symbolic-ref");
    return ref.slice(HEADS.length);
  });
}

function gitConfig(reads: PushReads, cwd: string): ReadonlyMap<string, readonly string[]> {
  return once(reads, ["config", cwd], () => {
    const settings = new Map<string, string[]>();
    const output = reads.io.git(cwd, ["config", "--includes", "--null", "--list"]);
    // HookIO always supplies -c core.fsmonitor=false, even with no on-disk settings.
    if (!output?.endsWith("\0") || output.startsWith("\0") || output.includes("\0\0"))
      invalid("config");
    for (const [key, value] of configEntries(output)) {
      if (!/^[a-zA-Z0-9-]+\.(?:.*\.)?[a-zA-Z][a-zA-Z0-9-]*$/.test(key)) invalid("config");
      const values = settings.get(key) ?? [];
      values.push(value ?? "true");
      settings.set(key, values);
    }
    if (!settings.has("core.fsmonitor")) invalid("config");
    return settings;
  });
}

function target(ref: string, force = false, deletion = false): PushTargetInfo {
  return {
    dstBranch: ref.startsWith(HEADS) ? ref.slice(HEADS.length) : ref,
    isTag: ref.startsWith(TAGS),
    isForce: force,
    isDelete: deletion,
  };
}

function configuredTargets(
  reads: PushReads,
  cwd: string,
  branch: string | undefined,
  specs: readonly string[],
): PushTargetInfo[] {
  return specs.map((spec) => {
    const force = spec.startsWith("+");
    const body = force ? spec.slice(1) : spec;
    const colon = body.indexOf(":");
    const source = colon === -1 ? body : body.slice(0, colon);
    const dest = colon === -1 ? "" : body.slice(colon + 1);
    if (body === ":") return target(":", force);
    if (body.includes("*") || (!source && !dest)) {
      throw new Error(
        "A configured Git push refspec can update multiple refs. Use an explicit branch refspec",
      );
    }
    if (dest.startsWith("refs/")) return target(dest, force, !source);
    const fullSource =
      source === "HEAD" || source === "@"
        ? branch && `${HEADS}${branch}`
        : single(
            reads.io.git(cwd, [
              "rev-parse",
              "--symbolic-full-name",
              "--verify",
              "--end-of-options",
              source,
            ]),
            "rev-parse",
          );
    if (fullSource && !validRef(fullSource, "refs/")) invalid("rev-parse");
    if (dest && fullSource?.startsWith(TAGS)) return target(`${TAGS}${dest}`, force);
    if (dest && fullSource?.startsWith(HEADS)) return target(dest, force);
    if (!dest && fullSource?.startsWith("refs/")) return target(fullSource, force);
    throw new Error(
      "A configured Git push destination is ambiguous. Use a fully qualified refspec",
    );
  });
}

function pushConfig(reads: PushReads, cwd: string, explicitRemote: string | null) {
  const branch = currentBranch(reads, cwd);
  const config = gitConfig(reads, cwd);
  const get = (name: string): string | undefined => config.get(name)?.at(-1);
  const upstream = branch && get(`branch.${branch}.remote`);
  const remote =
    explicitRemote ??
    (branch && get(`branch.${branch}.pushremote`)) ??
    get("remote.pushdefault") ??
    upstream ??
    "origin";
  const enabled = (key: string): boolean =>
    /^(true|yes|on|[+-]?\d*[1-9]\d*)$/i.test(get(key) ?? "");
  return {
    branch,
    remote,
    upstream,
    specs: config.get(`remote.${remote}.push`),
    merges: branch ? config.get(`branch.${branch}.merge`) : undefined,
    mirror: enabled(`remote.${remote}.mirror`),
    followTags: enabled("push.followtags"),
    mode: get("push.default")?.toLowerCase() ?? "simple",
  };
}

export function pushTargets(
  reads: PushReads,
  cwd: string,
  explicitRemote: string | null,
  implicit: boolean,
): readonly PushTargetInfo[] {
  checkRepository(reads, cwd);
  if (!implicit) {
    const branch = currentBranch(reads, cwd);
    return branch ? [target(branch)] : [];
  }
  const { branch, remote, upstream, specs, merges, mirror, mode } = pushConfig(
    reads,
    cwd,
    explicitRemote,
  );
  if (mirror)
    throw new Error("Git push configuration enables mirroring. Review the remote configuration");
  if (specs) return configuredTargets(reads, cwd, branch, specs);
  if (mode === "matching") return [target(":")];
  if (!branch || mode === "nothing") return [];
  if (
    (mode === "upstream" || mode === "tracking" || mode === "simple") &&
    remote === upstream &&
    merges
  ) {
    if (merges.length !== 1 || !merges[0]) return [];
    // A mismatched simple push normally errors. Still inspect its configured destination.
    return [target(merges[0]), ...(mode === "simple" ? [target(branch)] : [])];
  }
  if (mode === "current" || mode === "simple") return [target(branch)];
  return [];
}

export function followedTags(
  reads: PushReads,
  cwd: string,
  explicitRemote: string | null,
  explicitSources: readonly (string | null)[] | null,
): readonly PushTargetInfo[] | null {
  checkRepository(reads, cwd);
  const { branch, remote, upstream, specs, merges, mode, followTags } = pushConfig(
    reads,
    cwd,
    explicitRemote,
  );
  if (!followTags) return [];
  const tags = tagRefs(
    reads.io.git(cwd, ["for-each-ref", "--format=%(objecttype)%09%(refname)", "refs/tags/v*"]),
  );
  if (!tags.size) return [];

  let sources = explicitSources;
  if (sources === null) {
    if (specs) {
      sources = specs.map((spec) => spec.replace(/^\+/, "").split(":")[0] ?? "");
    } else {
      if (mode === "matching") return []; // pushTargets denies the batch.
      if (!branch || mode === "nothing") return [];
      if (
        (mode === "upstream" || mode === "tracking") &&
        (remote !== upstream || merges?.length !== 1)
      )
        return [];
      if (mode === "simple" && remote === upstream && merges && merges[0] !== `${HEADS}${branch}`)
        return [];
      sources = [`${HEADS}${branch}`];
    }
  }

  const reachable = new Set<string>();
  for (const source of new Set(sources)) {
    if (!source) continue;
    const commit = single(
      reads.io.git(cwd, ["rev-parse", "--verify", "--end-of-options", `${source}^{commit}`]),
      "rev-parse",
    );
    if (!validOid(commit)) invalid("rev-parse");
    const merged = reads.io.git(cwd, [
      "for-each-ref",
      "--merged",
      commit,
      "--format=%(objecttype)%09%(refname)",
      "refs/tags/v*",
    ]);
    for (const ref of tagRefs(merged)) reachable.add(ref);
  }
  if (reachable.size === 0) return sources.includes(null) ? null : [];
  const output = reads.io.git(cwd, ["remote", "get-url", "--push", "--all", "--", remote], 2);
  const urls = output === null ? [remote] : lines(output, "remote get-url");
  if (!urls.length) invalid("remote get-url");
  const missing = new Set<string>();
  for (const url of urls) {
    const advertisement = reads.io.git(
      cwd,
      [
        "-c",
        "credential.helper=",
        "-c",
        "core.gitProxy=none",
        "ls-remote",
        "--refs",
        "--tags",
        "--",
        url,
        "refs/tags/v*",
      ],
      128,
      {
        env: {
          GIT_ALLOW_PROTOCOL: "file:git:http:https:ssh",
          GIT_SSH_COMMAND: "ssh -oBatchMode=yes",
        },
      },
    );
    if (advertisement === null)
      throw new Error(
        "Could not verify remote release tags. Check the remote or push the branch with --no-follow-tags",
      );
    const advertised = tagRefs(advertisement, true);
    for (const tag of reachable) {
      if (!advertised.has(tag)) missing.add(tag);
    }
  }
  if (missing.size > 0) return [...missing].map((tag) => target(tag));
  return sources.includes(null) ? null : [];
}
