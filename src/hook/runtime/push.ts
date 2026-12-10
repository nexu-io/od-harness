import { isProtectedTag } from "../rules/data.ts";
import { type PushTargetInfo } from "../types.ts";
import { configEntries } from "./git-config.ts";
import type { HookIO } from "./io.ts";

const HEADS = "refs/heads/";
const TAGS = "refs/tags/";

// A pre-tool hook decides before the command runs, so the repository does not change while it
// does. pushTargets and followedTags both read the work tree check, the branch and the config of
// the same directory. Each Git process costs 50-300 ms on Windows, so one hook run (one HookIO)
// reads each of them once.
const reads = new WeakMap<HookIO, Map<string, unknown>>();

function once<T>(io: HookIO, key: readonly string[], read: () => T): T {
  let cache = reads.get(io);
  if (!cache) {
    cache = new Map();
    reads.set(io, cache);
  }
  const id = JSON.stringify(key);
  if (cache.has(id)) return cache.get(id) as T;
  const value = read();
  cache.set(id, value);
  return value;
}

function insideWorkTree(io: HookIO, cwd: string): boolean {
  return once(
    io,
    ["inside", cwd],
    () => io.git(cwd, ["rev-parse", "--is-inside-work-tree"], 128) !== null,
  );
}

function currentBranch(io: HookIO, cwd: string): string | undefined {
  return once(io, ["branch", cwd], () => {
    const ref = io.git(cwd, ["symbolic-ref", "--quiet", "HEAD"], 1)?.trimEnd();
    return ref?.startsWith(HEADS) ? ref.slice(HEADS.length) : undefined;
  });
}

function gitConfig(io: HookIO, cwd: string): ReadonlyMap<string, readonly string[]> {
  return once(io, ["config", cwd], () => {
    const settings = new Map<string, string[]>();
    const output = io.git(cwd, ["config", "--includes", "--null", "--list"]) ?? "";
    for (const [key, value] of configEntries(output)) {
      const values = settings.get(key) ?? [];
      values.push(value ?? "true");
      settings.set(key, values);
    }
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
  io: HookIO,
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
    if (body.includes("*") || (!source && !dest)) {
      throw new Error(
        "A configured Git push refspec can update multiple refs. Use an explicit branch refspec",
      );
    }
    if (dest.startsWith("refs/")) return target(dest, force, !source);
    const fullSource =
      source === "HEAD" || source === "@"
        ? branch && `${HEADS}${branch}`
        : (
            io.git(
              cwd,
              ["rev-parse", "--symbolic-full-name", "--verify", "--end-of-options", source],
              128,
            ) ?? ""
          ).trimEnd();
    if (dest && fullSource?.startsWith(TAGS)) return target(`${TAGS}${dest}`, force);
    if (dest && fullSource?.startsWith(HEADS)) return target(dest, force);
    if (!dest && fullSource?.startsWith("refs/")) return target(fullSource, force);
    throw new Error(
      "A configured Git push destination is ambiguous. Use a fully qualified refspec",
    );
  });
}

function pushConfig(io: HookIO, cwd: string, explicitRemote: string | null) {
  const branch = currentBranch(io, cwd);
  const config = gitConfig(io, cwd);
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
  io: HookIO,
  cwd: string,
  explicitRemote: string | null,
  implicit: boolean,
): readonly PushTargetInfo[] {
  if (!insideWorkTree(io, cwd)) return [];
  if (!implicit) {
    const branch = currentBranch(io, cwd);
    return branch ? [target(branch)] : [];
  }
  const { branch, remote, upstream, specs, merges, mirror, mode } = pushConfig(
    io,
    cwd,
    explicitRemote,
  );
  if (mirror)
    throw new Error("Git push configuration enables mirroring. Review the remote configuration");
  if (specs) return configuredTargets(io, cwd, branch, specs);
  if (!branch || mode === "matching" || mode === "nothing") return [];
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
  io: HookIO,
  cwd: string,
  explicitRemote: string | null,
  explicitSources: readonly (string | null)[] | null,
): readonly PushTargetInfo[] | null {
  if (!insideWorkTree(io, cwd)) return [];
  const { branch, remote, upstream, specs, merges, mode, followTags } = pushConfig(
    io,
    cwd,
    explicitRemote,
  );
  if (!followTags) return [];
  const tags =
    io.git(cwd, ["for-each-ref", "--format=%(objecttype)%09%(refname)", "refs/tags/v*"]) ?? "";
  if (!tags.startsWith("tag\t") && !tags.includes("\ntag\t")) return [];

  let sources = explicitSources;
  if (sources === null) {
    if (specs) {
      sources = specs.map((spec) => spec.replace(/^\+/, "").split(":")[0] ?? "");
    } else {
      if (mode === "matching") return null;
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
    const commit = io
      .git(cwd, ["rev-parse", "--verify", "--end-of-options", `${source}^{commit}`], 128)
      ?.trim();
    if (!commit) continue;
    const merged =
      io.git(cwd, [
        "for-each-ref",
        "--merged",
        commit,
        "--format=%(objecttype)%09%(refname)",
        "refs/tags/v*",
      ]) ?? "";
    for (const item of merged.trimEnd().split("\n")) {
      const ref = item.slice(4);
      if (item.startsWith("tag\t") && isProtectedTag(ref)) reachable.add(ref);
    }
  }
  if (reachable.size === 0) return sources.includes(null) ? null : [];
  const urls = io
    .git(cwd, ["remote", "get-url", "--push", "--all", "--", remote], 2)
    ?.trimEnd()
    .split("\n") ?? [remote];
  let unknown = sources.includes(null);
  const missing = new Set<string>();
  for (const url of urls) {
    const advertisement = io.git(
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
        timeout: 650,
        env: {
          GIT_ALLOW_PROTOCOL: "file:git:http:https:ssh",
          GIT_SSH_COMMAND: "ssh -oBatchMode=yes",
        },
      },
    );
    if (advertisement === null) {
      unknown = true;
      continue;
    }
    const advertised = new Set(
      advertisement
        .trimEnd()
        .split("\n")
        .map((line) => line.split("\t")[1]),
    );
    for (const tag of reachable) {
      if (!advertised.has(tag)) missing.add(tag);
    }
  }
  return missing.size > 0 ? [...missing].map((tag) => target(tag)) : unknown ? null : [];
}
