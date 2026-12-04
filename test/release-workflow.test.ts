// The release workflow publishes through npm trusted publishing only, from version tags on main,
// after the same checks as CI. Its shell steps run here against a scratch git repository.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

const release = parse(text, { strict: true, uniqueKeys: true }) as {
  on: Record<string, unknown>;
  permissions: Record<string, string>;
  jobs: Record<string, { environment: string; permissions: Record<string, string>; steps: Step[] }>;
};
const job = release.jobs.publish;
const steps = job?.steps ?? [];
const step = (name: string): Step => {
  const found = steps.find((s) => s.name === name);
  if (!found) throw new Error(`release.yml has no step named "${name}"`);
  return found;
};
const position = (name: string): number => steps.indexOf(step(name));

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

  it("gets an OIDC token in the npm environment and nothing else", () => {
    expect(Object.keys(release.jobs)).toEqual(["publish"]);
    expect(release.permissions).toEqual({});
    expect(job?.permissions).toEqual({ contents: "read", "id-token": "write" });
    expect(job?.environment).toBe("npm");
  });

  it("stores and reads no npm token", () => {
    expect(text).not.toMatch(/secrets\.|NODE_AUTH_TOKEN|NPM_TOKEN|_authToken/);
    for (const s of steps) {
      expect(s.with ?? {}, s.name ?? s.uses).not.toHaveProperty("registry-url");
      expect(s.with ?? {}, s.name ?? s.uses).not.toHaveProperty("token");
    }
  });

  it("restores no dependency cache", () => {
    const node = steps.find((s) => s.uses?.startsWith("actions/setup-node@"));
    expect(node?.with).toMatchObject({ "package-manager-cache": false });
    expect(node?.with).not.toHaveProperty("cache");
    const pnpm = steps.find((s) => s.uses?.startsWith("pnpm/action-setup@"));
    expect(pnpm?.with?.cache ?? false).toBe(false);
  });

  it("checks the tag, runs check and smoke, then publishes the packed tarball", () => {
    expect(steps[0]?.uses).toMatch(/^actions\/checkout@/);
    expect(steps[0]?.with).toMatchObject({ "fetch-depth": 0, "persist-credentials": false });
    const order = ["Check the tag", "Install", "Check", "Smoke test the packed tarball", "Pack"];
    const positions = [...order, "Publish"].map(position);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(step("Install").run).toBe("pnpm install --frozen-lockfile");
    expect(step("Check").run).toBe("pnpm check");
    expect(step("Smoke test the packed tarball").run).toBe("pnpm smoke");
    expect(step("Publish").env?.TARBALL).toBe("${{ steps.pack.outputs.tarball }}");
    expect(step("Publish").run).toContain('npm publish "$TARBALL" --access public');
    expect(step("Publish").run).not.toMatch(/--tag\b/);
  });

  it("pins every action to a commit SHA with the version in a comment", () => {
    const uses = [...text.matchAll(/^\s*(?:- )?uses: (.+)$/gm)].map((m) => m[1]);
    expect(uses).toHaveLength(3);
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
    name: string,
    env: Record<string, string>,
    prelude = "",
  ): { status: number; output: string } => {
    const result = spawnSync("bash", ["-e", "-c", `${prelude}${step(name).run ?? ""}`], {
      cwd: repo.dir,
      encoding: "utf8",
      env: { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, ...env },
    });
    return { status: result.status ?? 1, output: `${result.stdout}${result.stderr}` };
  };

  // main has the commit that sets 1.2.3; a side branch has one more commit that main lacks.
  repo.write("package.json", JSON.stringify({ version: "1.2.3" }));
  const onMain = repo.commit("main");
  const offMain = repo.commit("side");
  execFileSync("git", ["update-ref", "refs/remotes/origin/main", onMain], { cwd: repo.dir });

  it("accepts the version tag on a commit of main", () => {
    expect(run("Check the tag", { TAG: "v1.2.3", GITHUB_SHA: onMain }).status).toBe(0);
  });

  it("rejects a tag that differs from the package.json version", () => {
    const result = run("Check the tag", { TAG: "v1.2.4", GITHUB_SHA: onMain });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("does not match package.json version '1.2.3'");
  });

  it("rejects a commit that is not on main", () => {
    const result = run("Check the tag", { TAG: "v1.2.3", GITHUB_SHA: offMain });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("which is not on main");
  });

  // pnpm is stubbed as an exported bash function that writes $PACKS tarballs.
  const STUB = `pnpm() { i=0; while [ "$i" -lt "$PACKS" ]; do i=$((i + 1)); touch "$3/pkg-$i.tgz"; done; }
export -f pnpm
`;
  const pack = (packs: number): { status: number; output: string; tarball: string } => {
    const temp = mkdtempSync(path.join(runners, "runner-"));
    const output = path.join(temp, "output");
    writeFileSync(output, "");
    const result = run(
      "Pack",
      { RUNNER_TEMP: temp, GITHUB_OUTPUT: output, PACKS: String(packs) },
      STUB,
    );
    return { ...result, tarball: readFileSync(output, "utf8").trim() };
  };

  it("outputs the one tarball pnpm pack wrote", () => {
    const result = pack(1);
    expect(result.status).toBe(0);
    expect(result.tarball).toMatch(/^tarball=.*\/pack\/pkg-1\.tgz$/);
  });

  it("fails unless pnpm pack wrote exactly one tarball", () => {
    for (const packs of [0, 2]) {
      const result = pack(packs);
      expect(result.status, String(packs)).not.toBe(0);
      expect(result.output).toContain("Expected exactly one tarball");
      expect(result.tarball).toBe("");
    }
  });
});
