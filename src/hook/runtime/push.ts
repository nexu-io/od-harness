import { type PushTargetInfo } from "../types.ts";
import type { HookIO } from "./io.ts";

const HEADS = "refs/heads/";
const TAGS = "refs/tags/";

function currentBranch(io: HookIO, cwd: string): string | undefined {
  const ref = io.git(cwd, ["symbolic-ref", "--quiet", "HEAD"], 1)?.trimEnd();
  return ref?.startsWith(HEADS) ? ref.slice(HEADS.length) : undefined;
}

function gitConfig(io: HookIO, cwd: string): Map<string, string[]> {
  const settings = new Map<string, string[]>();
  for (const item of (io.git(cwd, ["config", "--includes", "--null", "--list"]) ?? "").split(
    "\0",
  )) {
    if (!item) continue;
    const separator = item.indexOf("\n");
    const key = separator === -1 ? item : item.slice(0, separator);
    const value = separator === -1 ? "true" : item.slice(separator + 1);
    const values = settings.get(key) ?? [];
    values.push(value);
    settings.set(key, values);
  }
  return settings;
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

export function pushTargets(
  io: HookIO,
  cwd: string,
  explicitRemote: string | null,
  implicit: boolean,
): readonly PushTargetInfo[] {
  if (io.git(cwd, ["rev-parse", "--is-inside-work-tree"], 128) === null) return [];
  const branch = currentBranch(io, cwd);
  if (!implicit) return branch ? [target(branch)] : [];

  const config = gitConfig(io, cwd);
  const get = (name: string): string | undefined => config.get(name)?.at(-1);
  const upstream = branch && get(`branch.${branch}.remote`);
  const remote =
    explicitRemote ??
    (branch && get(`branch.${branch}.pushremote`)) ??
    get("remote.pushdefault") ??
    upstream ??
    "origin";
  const enabled = (key: string): boolean => /^(true|yes|on|[1-9]\d*)$/i.test(get(key) ?? "");
  if (enabled(`remote.${remote}.mirror`) || enabled("push.followtags")) {
    throw new Error(
      "Git push configuration enables mirroring or following tags. Review the remote configuration",
    );
  }
  const specs = config.get(`remote.${remote}.push`);
  if (specs) return configuredTargets(io, cwd, branch, specs);

  const mode = get("push.default")?.toLowerCase() ?? "simple";
  if (mode === "matching") {
    throw new Error(
      "Git push.default=matching can update multiple branches. Use an explicit branch refspec",
    );
  }
  if (!branch || mode === "nothing") return [];
  const merges = config.get(`branch.${branch}.merge`);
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
