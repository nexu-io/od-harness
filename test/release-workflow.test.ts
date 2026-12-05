// The release workflow publishes through npm trusted publishing only, from version tags on main,
// after the same checks as CI. A read-only `verify` job runs the repository's code and hands the
// tarball to a `publish` job that holds the OIDC token and runs nothing from the repository. The
// shell steps run here against a scratch git repository, with pnpm and npm stubbed.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { createRepo } from "./cli/repo.ts";

const file = path.resolve(import.meta.dirname, "../.github/workflows/release.yml");
const text = readFileSync(file, "utf8");

interface Step {
  name?: string;
  id?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}

interface Job {
  needs?: string | string[];
  environment?: string;
  permissions: Record<string, string>;
  outputs?: Record<string, string>;
  steps: Step[];
}

const release = parse(text, { strict: true, uniqueKeys: true }) as {
  on: Record<string, unknown>;
  permissions: Record<string, string>;
  jobs: Record<string, Job>;
};
const verify = release.jobs.verify as Job;
const publish = release.jobs.publish as Job;
const allSteps = [...(verify?.steps ?? []), ...(publish?.steps ?? [])];
const stepIn = (job: Job, name: string): Step => {
  const found = job.steps.find((s) => s.name === name);
  if (!found) throw new Error(`release.yml has no step named "${name}"`);
  return found;
};
const position = (job: Job, name: string): number => job.steps.indexOf(stepIn(job, name));
const usesOf = (job: Job, action: string): Step | undefined =>
  job.steps.find((s) => s.uses?.startsWith(`${action}@`));

// GitHub's filter pattern syntax, as far as the tag pattern uses it.
const filterToRegExp = (pattern: string): RegExp =>
  new RegExp(`^${pattern.replaceAll(".", "\\.").replaceAll("*", "[^/]*")}$`);

describe("release.yml", () => {
  it("runs only for version tags, never for the major tag callers pin", () => {
    expect(release.on).toEqual({ push: { tags: ["v[0-9]+.[0-9]+.[0-9]+*"] } });
    const tag = filterToRegExp("v[0-9]+.[0-9]+.[0-9]+*");
    for (const t of ["v0.1.0-alpha.1", "v0.2.0", "v1.0.0", "v12.3.45-rc.1"]) {
      expect(t, t).toMatch(tag);
    }
    for (const t of ["v1", "v1.2", "0.1.0", "latest", "vx.1.0"]) expect(t, t).not.toMatch(tag);
  });

  it("verifies with read access only, outside the npm environment", () => {
    expect(Object.keys(release.jobs)).toEqual(["verify", "publish"]);
    expect(release.permissions).toEqual({});
    expect(verify.permissions).toEqual({ contents: "read" });
    expect(verify).not.toHaveProperty("environment");
    expect(verify).not.toHaveProperty("needs");
  });

  it("publishes after verify, in the npm environment, with an OIDC token and nothing else", () => {
    expect(publish.needs).toBe("verify");
    expect(publish.environment).toBe("npm");
    expect(publish.permissions).toEqual({ "id-token": "write" });
  });

  it("runs no repository code in the publish job: no checkout, no install, no scripts", () => {
    const uses = publish.steps.flatMap((s) => (s.uses ? [s.uses.split("@")[0]] : []));
    expect(uses).toEqual(["actions/setup-node", "actions/download-artifact"]);
    const script = publish.steps.map((s) => s.run ?? "").join("\n");
    expect(script).not.toMatch(/\b(pnpm|npx|yarn|bun|node|corepack)\b/);
    expect(script).not.toMatch(/\bnpm (ci|install|i|run|exec|test|pack|rebuild)\b/);
    expect(script).not.toMatch(/(^|\s)(\.\/|bash |sh |source )/m);
    expect(stepIn(publish, "Publish").run).toContain("--ignore-scripts");
  });

  it("stores and reads no npm token", () => {
    expect(text).not.toMatch(/secrets\.|NODE_AUTH_TOKEN|NPM_TOKEN|_authToken/);
    for (const s of allSteps) {
      expect(s.with ?? {}, s.name ?? s.uses).not.toHaveProperty("registry-url");
      expect(s.with ?? {}, s.name ?? s.uses).not.toHaveProperty("token");
    }
  });

  it("restores no dependency cache", () => {
    for (const job of [verify, publish]) {
      const node = usesOf(job, "actions/setup-node");
      expect(node?.with).toMatchObject({ "package-manager-cache": false });
      expect(node?.with).not.toHaveProperty("cache");
    }
    const pnpm = usesOf(verify, "pnpm/action-setup");
    expect(pnpm?.with?.cache ?? false).toBe(false);
  });

  it("checks the tag, runs check and smoke, then packs and uploads the tarball", () => {
    expect(verify.steps[0]?.uses).toMatch(/^actions\/checkout@/);
    expect(verify.steps[0]?.with).toMatchObject({ "fetch-depth": 0, "persist-credentials": false });
    const order = [
      "Check the tag",
      "Install",
      "Check",
      "Smoke test the packed tarball",
      "Pack",
      "Upload the tarball",
    ];
    const positions = order.map((name) => position(verify, name));
    expect(positions).toEqual(positions.toSorted((a, b) => a - b));
    expect(stepIn(verify, "Install").run).toBe("pnpm install --frozen-lockfile");
    expect(stepIn(verify, "Check").run).toBe("pnpm check");
    expect(stepIn(verify, "Smoke test the packed tarball").run).toBe("pnpm smoke");
  });

  it("hands the tarball over as an artifact, with its SHA-256 as a job output", () => {
    const upload = stepIn(verify, "Upload the tarball");
    const download = stepIn(publish, "Download the tarball");
    expect(upload.uses).toMatch(/^actions\/upload-artifact@/);
    expect(download.uses).toMatch(/^actions\/download-artifact@/);
    expect(upload.with).toMatchObject({
      name: "package",
      path: "${{ steps.pack.outputs.dir }}",
      "if-no-files-found": "error",
    });
    expect(download.with).toEqual({ name: "package", path: "${{ runner.temp }}/package" });
    expect(verify.outputs).toMatchObject({
      tarball: "${{ steps.pack.outputs.tarball }}",
      sha256: "${{ steps.pack.outputs.sha256 }}",
      "node-version": "${{ steps.node.outputs.node-version }}",
    });
    expect(usesOf(publish, "actions/setup-node")?.with?.["node-version"]).toBe(
      "${{ needs.verify.outputs.node-version }}",
    );
    const order = ["Download the tarball", "Verify the tarball", "Publish"];
    const positions = order.map((name) => position(publish, name));
    expect(positions).toEqual(positions.toSorted((a, b) => a - b));
    expect(stepIn(publish, "Verify the tarball").env).toEqual({
      TARBALL: "${{ needs.verify.outputs.tarball }}",
      SHA256: "${{ needs.verify.outputs.sha256 }}",
    });
    expect(stepIn(publish, "Publish").env).toEqual({
      TARBALL: "${{ needs.verify.outputs.tarball }}",
    });
  });

  it("passes workflow values to scripts through env, never inline", () => {
    for (const s of allSteps) expect(s.run ?? "", s.name).not.toContain("${{");
  });

  it("pins every action to a commit SHA with the version in a comment", () => {
    const uses = [...text.matchAll(/^\s*(?:- )?uses: (.+)$/gm)].map((m) => m[1]);
    expect(uses).toHaveLength(6);
    for (const line of uses) expect(line).toMatch(/^[\w-]+\/[\w-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
  });
});

describe("release.yml shell steps", () => {
  const repo = createRepo();
  const runners = mkdtempSync(path.join(tmpdir(), "od-harness-release-"));
  afterAll(() => {
    repo.cleanup();
    rmSync(runners, { recursive: true, force: true });
  });
  const run = (
    script: string | undefined,
    env: Record<string, string>,
    prelude = "",
  ): { status: number; output: string } => {
    const result = spawnSync("bash", ["-e", "-c", `${prelude}${script ?? ""}`], {
      cwd: repo.dir,
      encoding: "utf8",
      env: { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin:/sbin`, ...env },
    });
    return { status: result.status ?? 1, output: `${result.stdout}${result.stderr}` };
  };

  // main has the commit that sets 1.2.3; a side branch has one more commit that main lacks.
  repo.write("package.json", JSON.stringify({ version: "1.2.3" }));
  const onMain = repo.commit("main");
  const offMain = repo.commit("side");
  execFileSync("git", ["update-ref", "refs/remotes/origin/main", onMain], { cwd: repo.dir });

  const checkTag = (
    manifest: Record<string, unknown>,
    tag: string,
    sha = onMain,
  ): { status: number; output: string } => {
    repo.write("package.json", JSON.stringify(manifest));
    return run(stepIn(verify, "Check the tag").run, { TAG: tag, GITHUB_SHA: sha });
  };

  it("accepts the version tag on a commit of main", () => {
    expect(checkTag({ version: "1.2.3" }, "v1.2.3").status).toBe(0);
  });

  it("rejects a tag that differs from the package.json version", () => {
    const result = checkTag({ version: "1.2.3" }, "v1.2.4");
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("does not match package.json version '1.2.3'");
  });

  it("rejects a commit that is not on main", () => {
    const result = checkTag({ version: "1.2.3" }, "v1.2.3", offMain);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("which is not on main");
  });

  it("accepts a prerelease with a dist-tag other than latest", () => {
    const manifest = { version: "1.2.3-alpha.1", publishConfig: { tag: "alpha" } };
    expect(checkTag(manifest, "v1.2.3-alpha.1").status).toBe(0);
  });

  it.each([
    ["no publishConfig", { version: "1.2.3-alpha.1" }, "'unset'"],
    [
      "no publishConfig.tag",
      { version: "1.2.3-rc.0", publishConfig: { access: "public" } },
      "'unset'",
    ],
    [
      "publishConfig.tag latest",
      { version: "1.2.3-beta.2", publishConfig: { tag: "latest" } },
      "'latest'",
    ],
  ])("rejects a prerelease with %s", (_label, manifest, shown) => {
    const result = checkTag(manifest, `v${manifest.version}`);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain(`is a prerelease, but publishConfig.tag is ${shown}`);
  });

  it("treats `-` in build metadata as no prerelease", () => {
    expect(checkTag({ version: "1.2.3+build-7" }, "v1.2.3+build-7").status).toBe(0);
  });

  // pnpm is stubbed as an exported bash function that writes $PACKS tarballs with package/package.json.
  const STUB = `pnpm() {
  i=0
  while [ "$i" -lt "$PACKS" ]; do
    i=$((i + 1))
    stage=$(mktemp -d)
    mkdir -p "$stage/package"
    printf '%s' "$PACK_MANIFEST" > "$stage/package/package.json"
    tar -czf "$3/pkg-$i.tgz" -C "$stage" package
    rm -rf "$stage"
  done
}
export -f pnpm
`;
  const pack = (
    packs: number,
    manifest: Record<string, unknown> = { version: "1.2.3" },
  ): { status: number; output: string; outputs: Record<string, string>; dir: string } => {
    const temp = mkdtempSync(path.join(runners, "runner-"));
    const output = path.join(temp, "output");
    writeFileSync(output, "");
    const result = run(
      stepIn(verify, "Pack").run,
      {
        RUNNER_TEMP: temp,
        GITHUB_OUTPUT: output,
        PACKS: String(packs),
        PACK_MANIFEST: JSON.stringify(manifest),
      },
      STUB,
    );
    const outputs = Object.fromEntries(
      readFileSync(output, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => line.split("=", 2) as [string, string]),
    );
    return { ...result, outputs, dir: path.join(temp, "pack") };
  };

  it("outputs the one tarball pnpm pack wrote, with its SHA-256 next to it", () => {
    const result = pack(1);
    expect(result.status).toBe(0);
    expect(result.outputs.dir).toBe(result.dir);
    expect(result.outputs.tarball).toBe("pkg-1.tgz");
    const sha256 = createHash("sha256")
      .update(readFileSync(path.join(result.dir, "pkg-1.tgz")))
      .digest("hex");
    expect(result.outputs.sha256).toBe(sha256);
    expect(readdirSync(result.dir).toSorted()).toEqual(["pkg-1.tgz", "pkg-1.tgz.sha256"]);
    expect(readFileSync(path.join(result.dir, "pkg-1.tgz.sha256"), "utf8")).toBe(
      `${sha256}  pkg-1.tgz\n`,
    );
  });

  it("prints the effective dist-tag from the packed tarball's package.json (defaulting to latest)", () => {
    const alpha = pack(1, { version: "1.2.3-alpha.1", publishConfig: { tag: "alpha" } });
    expect(alpha.status).toBe(0);
    expect(alpha.output).toContain("dist-tag: alpha");

    const latest = pack(1, { version: "1.2.3", publishConfig: { access: "public" } });
    expect(latest.status).toBe(0);
    expect(latest.output).toContain("dist-tag: latest");
  });

  it("fails unless pnpm pack wrote exactly one tarball", () => {
    for (const packs of [0, 2]) {
      const result = pack(packs);
      expect(result.status, String(packs)).not.toBe(0);
      expect(result.output).toContain("Expected exactly one tarball");
      expect(result.outputs).toEqual({});
    }
  });

  // The publish job's steps, on what verify's Pack step produced.
  const downloaded = (): { temp: string; tarball: string; sha256: string } => {
    const packed = pack(1);
    const temp = mkdtempSync(path.join(runners, "publish-"));
    mkdirSync(path.join(temp, "package"));
    for (const f of readdirSync(packed.dir)) {
      writeFileSync(path.join(temp, "package", f), readFileSync(path.join(packed.dir, f)));
    }
    return { temp, tarball: packed.outputs.tarball ?? "", sha256: packed.outputs.sha256 ?? "" };
  };
  const verifyTarball = (env: Record<string, string>): { status: number; output: string } =>
    run(stepIn(publish, "Verify the tarball").run, env);

  it("publishes only a downloaded tarball whose SHA-256 matches verify's output", () => {
    const { temp, tarball, sha256 } = downloaded();
    expect(verifyTarball({ RUNNER_TEMP: temp, TARBALL: tarball, SHA256: sha256 }).status).toBe(0);
  });

  it("refuses a tarball that changed after verify packed it", () => {
    const { temp, tarball, sha256 } = downloaded();
    writeFileSync(path.join(temp, "package", tarball), "tampered\n");
    const result = verifyTarball({ RUNNER_TEMP: temp, TARBALL: tarball, SHA256: sha256 });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("does not have the SHA-256 verify reported");
  });

  it("refuses a missing tarball or a name that is not a plain file name", () => {
    const { temp, sha256 } = downloaded();
    const missing = verifyTarball({ RUNNER_TEMP: temp, TARBALL: "other.tgz", SHA256: sha256 });
    expect(missing.status).not.toBe(0);
    expect(missing.output).toContain("The package artifact has no other.tgz");
    for (const name of ["", "../pkg-1.tgz", ".hidden.tgz"]) {
      const result = verifyTarball({ RUNNER_TEMP: temp, TARBALL: name, SHA256: sha256 });
      expect(result.status, name).not.toBe(0);
      expect(result.output).toContain("no usable tarball name");
    }
  });

  it("publishes the downloaded tarball with npm, public, without scripts or a --tag override", () => {
    const { temp, tarball } = downloaded();
    const log = path.join(temp, "npm.log");
    const npm = `npm() { echo "$*" >> "$LOG"; }
export -f npm
`;
    const result = run(
      stepIn(publish, "Publish").run,
      { RUNNER_TEMP: temp, TARBALL: tarball, LOG: log },
      npm,
    );
    expect(result.status).toBe(0);
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
      "--version",
      `publish ${temp}/package/${tarball} --access public --ignore-scripts`,
    ]);
  });
});
