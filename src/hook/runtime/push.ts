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

/** roots are work trees that the runtime already resolved for this decision. */
export function pushReads(io: HookIO, roots: readonly string[] = []): PushReads {
  return { io, cache: new Map(roots.map((root) => [JSON.stringify(["inside", root]), undefined])) };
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

function tooMany(what: string, count: number, limit: number): never {
  throw new Error(`Too many ${what} to verify (${count} > ${limit})`);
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

function tagRefs(output: string | null): Set<string> {
  const read = "for-each-ref";
  const refs = new Set<string>();
  for (const record of lines(output, read)) {
    const [field, ref, extra] = record.split("\t");
    if (!field || !ref || extra !== undefined || !validRef(ref, TAGS + "v")) invalid(read);
    if (!["tag", "commit", "tree", "blob"].includes(field)) invalid(read);
    if (field === "tag" && isProtectedTag(ref)) refs.add(ref);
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

// Read a boolean the way Git does. Skip the process when the key is absent.
function configBool(reads: PushReads, cwd: string, key: string): boolean {
  return once(reads, ["bool", cwd, key], () => {
    if (!gitConfig(reads, cwd).has(key)) return false;
    const value = reads.io.git(cwd, ["config", "--includes", "--type=bool", "--get", key]);
    if (value !== "true\n" && value !== "false\n") invalid("config");
    return value === "true\n";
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
            reads.io.git(
              cwd,
              ["rev-parse", "--symbolic-full-name", "--verify", "--end-of-options", source],
              [],
              { env: localRead.env },
            ),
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
  return {
    branch,
    remote,
    upstream,
    specs: config.get(`remote.${remote}.push`),
    merges: branch ? config.get(`branch.${branch}.merge`) : undefined,
    mirror: configBool(reads, cwd, `remote.${remote}.mirror`),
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

// Where Git sends a refspec without a colon, such as `git push origin topic`, when a matching
// remote.<name>.push entry or push.default=upstream's branch.<name>.merge can map it. The hook
// resolves only exact literal cases: one local branch mapped to a full refs/heads/ or refs/tags/
// destination. null means Git pushes the source to its own name. undefined means the mapping is
// possible but not verifiable (a leading +, wildcards, short destinations, ambiguous sources).
// An undefined remote means the command names it dynamically.
export function mappedTarget(
  reads: PushReads,
  cwd: string,
  explicitRemote: string | null | undefined,
  source: string,
): MappedTarget | null | undefined {
  checkRepository(reads, cwd);
  const config = gitConfig(reads, cwd);
  // Decide from the config alone first: most pushes need neither the branch nor a source read.
  const mode = config.get("push.default")?.at(-1)?.toLowerCase() ?? "simple";
  const upstream = mode === "upstream" || mode === "tracking";
  const anySpecs = [...config.keys()].some((key) => /^remote\..+\.push$/.test(key));
  if (anySpecs && explicitRemote === undefined) return undefined;
  const specs = anySpecs ? pushConfig(reads, cwd, explicitRemote ?? null).specs : undefined;
  if (!specs && !upstream) return null;
  // Git looks the refspec up as written, so `+topic` can name a branch called +topic.
  if (source.startsWith("+")) return undefined;
  const matches = localSources(reads, cwd, source);
  // Git pushes a source that matches no local ref without a mapping, and the push fails.
  if (!matches.length) return null;
  const full = matches[0];
  // Git may still pick one of several matches by its strong/weak rules. Do not guess.
  if (matches.length > 1) return undefined;
  // push.default=upstream maps only branches. remote.<name>.push could map anything.
  if (!full?.startsWith(HEADS)) return specs ? undefined : null;
  // Git's query_refspecs skips entries without a destination, applies negative entries to the
  // whole list and expands wildcards. Do not model that: any entry other than a plain
  // refs/heads/X:refs/heads/Y or refs/heads/X:refs/tags/Y line makes the mapping unknown.
  const entries: { key: string; dest: MappedTarget }[] = [];
  for (const spec of specs ?? []) {
    const force = spec.startsWith("+");
    const body = force ? spec.slice(1) : spec;
    const colon = body.indexOf(":");
    if (colon === -1 || body.includes("*")) return undefined;
    const key = body.slice(0, colon);
    const dest = fullDestination(body.slice(colon + 1), force);
    if (!validRef(key, HEADS) || !dest) return undefined;
    entries.push({ key, dest });
  }
  const entry = entries.find(({ key }) => key === full);
  if (entry) return entry.dest;
  if (!upstream) return null;
  const branch = full.slice(HEADS.length);
  if (!config.get(`branch.${branch}.remote`)?.at(-1)) return null;
  const merges = config.get(`branch.${branch}.merge`);
  if (merges?.length !== 1 || !merges[0]) return null;
  return fullDestination(merges[0], false);
}

interface MappedTarget {
  /** The full destination ref, refs/heads/... or refs/tags/... */
  readonly ref: string;
  readonly force: boolean;
}

// A short destination can match a remote tag or another namespace, so only full names count.
function fullDestination(ref: string, force: boolean): MappedTarget | undefined {
  const valid = validRef(ref, HEADS) || validRef(ref, TAGS);
  return valid ? { ref, force } : undefined;
}

// Every local ref that Git's refname_match accepts for the source, compared literally. Read only
// ref names, so no object is looked up and no promisor is contacted.
function localSources(reads: PushReads, cwd: string, source: string): string[] {
  // A ref name cannot contain these, and for-each-ref would treat them as a pattern.
  if (!source || /[*?[\\]/.test(source)) return [];
  const names = refNames(source);
  const output = reads.io.git(
    cwd,
    ["for-each-ref", "--format=%(refname)", "--", ...names],
    [],
    localRead,
  );
  const refs = lines(output, "for-each-ref");
  if (refs.some((ref) => !validRef(ref, "refs/"))) invalid("for-each-ref");
  return refs.filter((ref) => names.includes(ref));
}

const localRead = {
  env: { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" },
  rejectStderr: true,
};
const tagFormat = ["--format=%(objecttype)%09%(refname)", "refs/tags/v*", "refs/tags/v*/**"];

function remoteRefs(reads: PushReads, cwd: string, url: string): Map<string, string> {
  const advertisement = reads.io.git(
    cwd,
    ["-c", "credential.helper=", "-c", "core.gitProxy=none", "ls-remote", "--refs", "--", url],
    128,
    {
      env: {
        GIT_NO_LAZY_FETCH: "1",
        GIT_ALLOW_PROTOCOL: "file:git:http:https:ssh",
        GIT_SSH_COMMAND: "ssh -oBatchMode=yes",
      },
    },
  );
  if (advertisement === null)
    throw new Error("Could not verify remote release tags. Check the remote");
  const refs = new Map<string, string>();
  for (const record of lines(advertisement, "ls-remote")) {
    const [oid, ref, extra] = record.split("\t");
    if (
      !oid ||
      !validOid(oid) ||
      !ref ||
      !validRef(ref, "refs/") ||
      extra !== undefined ||
      refs.has(ref)
    )
      invalid("ls-remote");
    refs.set(ref, oid);
  }
  return refs;
}

// Query both the object and its peeled form. A missing object in a complete clone
// contributes no tip, but a present tag that cannot be peeled is a read failure.
function localTips(reads: PushReads, cwd: string, objects: string[]): string[] {
  if (!objects.length) return [];
  if (objects.length > 10000) tooMany("distinct remote objects", objects.length, 10000);
  const input = objects.map((oid) => `${oid}\n${oid}^{}\n`).join("");
  const records = lines(
    reads.io.git(cwd, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], [], {
      ...localRead,
      input,
    }),
    "cat-file",
  );
  if (records.length !== objects.length * 2) invalid("cat-file");
  const tips: string[] = [];
  for (const [i, oid] of objects.entries()) {
    const raw = records[2 * i];
    const peeled = records[2 * i + 1];
    if (raw === `${oid} missing` && peeled === `${oid}^{} missing`) continue;
    const [commit, type, extra] = peeled?.split(" ") ?? [];
    if (
      !commit ||
      !validOid(commit) ||
      !type ||
      !["commit", "tree", "blob"].includes(type) ||
      extra !== undefined ||
      (raw !== `${oid} tag` && (raw !== peeled || commit !== oid))
    )
      invalid("cat-file");
    if (type === "commit") tips.push(commit);
  }
  return tips;
}

// Git's ref_rev_parse_rules, which refname_match applies.
function refNames(name: string): string[] {
  // Concatenate: a ref name may contain `$&` or `$$`, which String.replace would expand.
  return [
    name,
    "refs/" + name,
    TAGS + name,
    HEADS + name,
    "refs/remotes/" + name,
    "refs/remotes/" + name + "/HEAD",
  ];
}

// Git's count_refspec_match: a short name such as heads/feature on the remote refs, or a push
// source on the local refs. A name that matches nothing or several refs has no single match.
function refspecMatch(name: string, refs: Iterable<string>): string | undefined {
  const names = new Set(refNames(name));
  const strong: string[] = [];
  const weak: string[] = [];
  for (const ref of refs) {
    if (!names.has(ref)) continue;
    const full = ref.length === name.length || ref.length === name.length + 5;
    (full || ref.startsWith(HEADS) || ref.startsWith(TAGS) ? strong : weak).push(ref);
  }
  const matches = strong.length ? strong : weak;
  return matches.length === 1 ? matches[0] : undefined;
}

function reachableTags(
  reads: PushReads,
  cwd: string,
  refs: Map<string, string>,
  updates: readonly (string | null)[],
): Set<string> {
  const shallow = once(reads, ["shallow", cwd], () => {
    const output = reads.io.git(cwd, ["rev-parse", "--is-shallow-repository"]);
    if (output !== "true\n" && output !== "false\n") invalid("rev-parse");
    return output === "true\n";
  });
  const partial = [...gitConfig(reads, cwd).keys()].some(
    (key) =>
      key === "extensions.partialclone" ||
      /^remote\..+\.partialclonefilter$/.test(key) ||
      (/^remote\..+\.promisor$/.test(key) && configBool(reads, cwd, key)),
  );
  if (shallow || partial)
    throw new Error("Cannot verify tag reachability in a shallow or partial clone");
  const tips = new Set<string>();
  const retained = new Map(refs);
  for (const spec of new Set(updates)) {
    const [source, dest] = spec?.replace(/^\+/, "").split(":") ?? [];
    if (!source) continue; // Git still considers a deleted ref's old tip.
    const commit = once(reads, ["source", cwd, source], () =>
      single(
        reads.io.git(
          cwd,
          ["rev-parse", "--verify", "--end-of-options", `${source}^{commit}`],
          [],
          localRead,
        ),
        "rev-parse",
      ),
    );
    if (!validOid(commit)) invalid("rev-parse");
    tips.add(commit);
    if (dest === "") continue; // Unknown destination. Do not discard any old tip.
    const name = dest ?? source;
    if (name.startsWith("refs/")) retained.delete(name);
    else if (dest) {
      const matched = refspecMatch(dest, refs.keys());
      if (matched) retained.delete(matched);
    } else {
      const ref = reads.io.git(
        cwd,
        ["rev-parse", "--symbolic-full-name", "--verify", "--end-of-options", source],
        [],
        localRead,
      );
      if (ref) retained.delete(single(ref, "rev-parse"));
    }
  }
  for (const tip of localTips(reads, cwd, [...new Set(retained.values())])) tips.add(tip);
  // Keep each traversal within the Windows command line limit, including SHA-256.
  // Repeated --merged lists the refs reachable from any of the tips, so batches add up.
  const all = [...tips];
  const reachable = new Set<string>();
  for (let i = 0; i < all.length; i += 384) {
    const batch = all.slice(i, i + 384).flatMap((tip) => ["--merged", tip]);
    const output = reads.io.git(cwd, ["for-each-ref", ...batch, ...tagFormat], [], localRead);
    for (const tag of tagRefs(output)) reachable.add(tag);
  }
  return reachable;
}

function checkTags(
  reads: PushReads,
  cwd: string,
  explicitRemote: string | null | undefined,
  explicitSources: readonly (string | null)[] | null,
): readonly PushTargetInfo[] | null {
  checkRepository(reads, cwd);
  if (!configBool(reads, cwd, "push.followtags")) return [];
  const tags = tagRefs(reads.io.git(cwd, ["for-each-ref", ...tagFormat], [], localRead));
  if (!tags.size) return [];

  if (explicitRemote === undefined) return null;
  const { branch, remote, upstream, specs, merges, mode } = pushConfig(reads, cwd, explicitRemote);
  let sources = explicitSources;
  if (sources === null) {
    if (specs) {
      sources = specs;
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
      const dest = mode === "upstream" || mode === "tracking" ? merges?.[0] : undefined;
      sources = [`${HEADS}${branch}:${dest ?? HEADS + branch}`];
    }
  }

  const output = reads.io.git(cwd, ["remote", "get-url", "--push", "--all", "--", remote], 2);
  const urls = output === null ? [remote] : lines(output, "remote get-url");
  if (!urls.length) invalid("remote get-url");
  const missing = new Set<string>();
  for (const url of urls) {
    const refs = remoteRefs(reads, cwd, url);
    const candidates = [...tags].filter((tag) => !refs.has(tag));
    if (!candidates.length) continue;
    if (sources.includes(null)) return null;
    const reachable = reachableTags(reads, cwd, refs, sources);
    for (const tag of candidates) {
      if (reachable.has(tag)) missing.add(tag);
    }
  }
  if (missing.size > 0) return [...missing].map((tag) => target(tag));
  return [];
}

export function followedTags(
  reads: PushReads,
  cwd: string,
  explicitRemote: string | null | undefined,
  explicitSources: readonly (string | null)[] | null,
): readonly PushTargetInfo[] | null {
  try {
    return checkTags(reads, cwd, explicitRemote, explicitSources);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Could not verify remote release tags";
    throw new Error(`${reason}. Push the branch with --no-follow-tags`, { cause: error });
  }
}
