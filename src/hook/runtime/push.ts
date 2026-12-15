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

function insideWorkTree(reads: PushReads, cwd: string): boolean {
  return once(
    reads,
    ["inside", cwd],
    () => reads.io.git(cwd, ["rev-parse", "--is-inside-work-tree"], 128) !== null,
  );
}

function currentBranch(reads: PushReads, cwd: string): string | undefined {
  return once(reads, ["branch", cwd], () => {
    const ref = reads.io.git(cwd, ["symbolic-ref", "--quiet", "HEAD"], 1)?.trimEnd();
    return ref?.startsWith(HEADS) ? ref.slice(HEADS.length) : undefined;
  });
}

function gitConfig(reads: PushReads, cwd: string): ReadonlyMap<string, readonly string[]> {
  return once(reads, ["config", cwd], () => {
    const settings = new Map<string, string[]>();
    const output = reads.io.git(cwd, ["config", "--includes", "--null", "--list"]) ?? "";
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
            reads.io.git(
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
  if (!insideWorkTree(reads, cwd)) return [];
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
  reads: PushReads,
  cwd: string,
  explicitRemote: string | null,
  explicitSources: readonly (string | null)[] | null,
): readonly PushTargetInfo[] | null {
  if (!insideWorkTree(reads, cwd)) return [];
  const { branch, remote, upstream, specs, merges, mode, followTags } = pushConfig(
    reads,
    cwd,
    explicitRemote,
  );
  if (!followTags) return [];
  const tags =
    reads.io.git(cwd, ["for-each-ref", "--format=%(objecttype)%09%(refname)", "refs/tags/v*"]) ??
    "";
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
    const commit = reads.io
      .git(cwd, ["rev-parse", "--verify", "--end-of-options", `${source}^{commit}`], 128)
      ?.trim();
    if (!commit) continue;
    const merged =
      reads.io.git(cwd, [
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
  const urls = reads.io
    .git(cwd, ["remote", "get-url", "--push", "--all", "--", remote], 2)
    ?.trimEnd()
    .split("\n") ?? [remote];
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
  if (missing.size > 0) return [...missing].map((tag) => target(tag));
  return sources.includes(null) ? null : [];
}
