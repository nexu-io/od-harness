import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EnvironmentError, showFile } from "../../src/cli/git.ts";
import { repo } from "./repo-fixture.ts";
import { lines } from "./repo.ts";
import { cli, config, run, verify } from "./verify-fixture.ts";

beforeEach(() => {
  vi.stubEnv("GITHUB_EVENT_NAME", "workflow_dispatch");
  vi.stubEnv("HARNESS_BASE_REF", undefined);
});
afterEach(() => vi.unstubAllEnvs());

function writeState(tight: boolean): string {
  repo.write(
    ".harness/config.json",
    JSON.stringify({
      verify: { lint: false, openapiCompat: true },
      openapiCompat: { mode: "enforce", specs: ["spec.json"] },
    }),
  );
  repo.write("package.json", '{"devDependencies":{"@opendesignai/harness":"0.8.0-alpha.1"}}');
  repo.write("big.ts", lines(tight ? 801 : 802));
  repo.write(
    "oxlint-suppressions.json",
    JSON.stringify({
      "big.ts": { "no-console": { count: tight ? 1 : 2 } },
    }),
  );
  repo.write(
    "spec.json",
    JSON.stringify({
      openapi: "3.0.3",
      info: { title: "Example", version: "1" },
      paths: tight ? { "/v1": { get: { responses: { 200: { description: "OK" } } } } } : {},
    }),
  );
  return repo.commit();
}

function push(before: string, ref = "refs/heads/main"): string {
  const event = path.join(repo.dir, ".git", "event.json");
  const after = repo.git("rev-parse", "HEAD");
  vi.stubEnv("GITHUB_EVENT_PATH", event);
  vi.stubEnv("GITHUB_EVENT_NAME", "push");
  vi.stubEnv("GITHUB_REF", ref);
  vi.stubEnv("GITHUB_SHA", after);
  vi.stubEnv("HARNESS_BASE_REF", before);
  writeFileSync(event, JSON.stringify({ before, after, ref }));
  return event;
}

function report(args: string[], status: number) {
  const result = run([...args, "--format=json"], true);
  expect(result.status, result.stderr || result.stdout).toBe(status);
  return JSON.parse(result.stdout);
}

it.each(["rewind", "diverge", "advance"])("uses the push before SHA across gates on %s", (kind) => {
  const old = writeState(false);
  const before = writeState(true);
  if (kind === "advance") writeState(false);
  else {
    repo.git("switch", "-q", "--detach", old);
    if (kind === "diverge") repo.commit("new history");
  }
  push(before);
  expect(report(["size"], 1)).toMatchObject({
    base: before,
    diagnostics: [{ kind: "size-limit" }],
  });
  expect(report(["ratchet", "--base", before], 1)).toMatchObject({
    base: before,
    diagnostics: [{ kind: "suppression-growth" }],
  });
  expect(report(["verify", "--ci", "--base", before], 1)).toMatchObject({
    base: before,
    changedFiles: ["big.ts", "oxlint-suppressions.json", "spec.json"],
    diagnostics: [
      { kind: "size-limit" },
      { kind: "suppression-growth" },
      { rule: "openapi-compat/removed-path" },
    ],
  });
});

it("rejects unverifiable push metadata, missing commits and mismatched checkouts or bases", () => {
  const before = writeState(true);
  const other = repo.commit();
  const after = repo.commit();
  const event = push(before);
  for (const payload of [
    "{",
    "{}",
    JSON.stringify({ before: other, after }),
    JSON.stringify({ before, after: other }),
    JSON.stringify({ before: "0".repeat(40), after }),
  ]) {
    writeFileSync(event, payload);
    expect(run(["size"], true).status).toBe(2);
  }
  rmSync(event);
  expect(run(["size"], true).status).toBe(2);
  push("f".repeat(40));
  expect(run(["size"], true).status).toBe(2);
  push(after);
  expect(run(["verify", "--ci", "--base", after], true).status).toBe(2);
  push(before);
  vi.stubEnv("GITHUB_SHA", other);
  expect(run(["verify", "--ci", "--base", before], true).status).toBe(2);
});

it.each([["size"], ["ratchet"], ["verify", "--ci"]].map((args) => ({ args })))(
  "distinguishes explicit refs from placeholders and exact SHAs for $args with size disabled",
  ({ args }) => {
    config({ lint: false, size: false });
    const base = repo.commit();
    const head = repo.commit();
    const newer = repo.commit();
    repo.git("switch", "-q", "--detach", head);
    repo.git("tag", "-a", "release", "-m", "release");
    for (const ref of ["release", head, newer]) {
      expect(report([...args, "--base", ref], 0).base).toBe(head);
    }
    expect(run([...args, "--base", "HEAD"], true).status).toBe(2);
    vi.stubEnv("HARNESS_BASE_REF", "HEAD");
    expect(run([...args, "--base", "HEAD"], true).status).toBe(2);
    expect(report([...args, "--base", "release"], 0).base).toBe(head);
    expect(report([...args, "--base", base], 0).base).toBe(base);
    expect(report([...args, "--base-sha", newer], 0).base).toBe(newer);
    for (const ref of ["HEAD", head, "0".repeat(40), base.slice(0, 8)]) {
      expect(run([...args, "--base-sha", ref], true).status).toBe(2);
    }
    expect(run([...args, "--base", base, "--base-sha", newer], true).status).toBe(2);
  },
);

it.each(["main", "tag at tip", "older tag"])(
  "runs CI checks with no changes against explicit origin/main on %s",
  (checkout) => {
    const head = writeState(false);
    const tip = checkout === "older tag" ? writeState(true) : head;
    repo.git("update-ref", "refs/remotes/origin/main", tip);
    if (checkout !== "main") {
      repo.git("switch", "-q", "--detach", head);
      push("0".repeat(40), "refs/tags/v1");
      vi.stubEnv("HARNESS_BASE_REF", undefined);
    }
    expect(report(["verify", "--ci", "--base", "origin/main"], 0)).toMatchObject({
      base: head,
      changedFiles: [],
      diagnostics: [],
      checks: ["lint-scope", "size", "ratchet", "openapi-compat"].map((id) => ({
        id,
        status: "passed",
      })),
    });
  },
);

it.each([
  ["pull_request", "HEAD"],
  ["merge_group", "HEAD^0"],
  ["workflow_dispatch", "HEAD~0"],
  ["workflow_dispatch", "@"],
  ["workflow_dispatch", "@~00^0"],
  ["workflow_dispatch", "HEAD^{commit}"],
  ["workflow_dispatch", "HEAD^{}"],
  ["workflow_dispatch", "HEAD^{/.*}"],
  ["workflow_dispatch", "HEAD@{0}"],
  ["workflow_dispatch", "@{0}"],
])("reports an unverified %s comparison against %s before checks run", (event, ref) => {
  writeState(true);
  writeState(false);
  vi.stubEnv("GITHUB_EVENT_NAME", event);
  if (event === "workflow_dispatch") vi.stubEnv("HARNESS_BASE_REF", "HEAD");
  expect(report(["verify", "--ci", "--base", ref, "--advisory"], 2)).toMatchObject({
    verdict: "unverified",
    phase: "base",
    checks: [],
  });
});

it.each(["size", "ratchet", "openapi-compat"])(
  "applies CI placeholder checks to both base flags for %s and keeps local HEAD",
  (gate) => {
    const head = writeState(false);
    repo.git("update-ref", "refs/remotes/origin/main", head);
    for (const flag of ["--base", "--merge-base"]) {
      expect(report([gate, flag, "origin/main"], 0).diagnostics).toEqual([]);
      expect(run([gate, flag, "HEAD~0"], true).status).toBe(2);
      expect(run([gate, flag, "HEAD"]).status).toBe(0);
    }
  },
);

it.each(["clones", "unused"])("rejects a standalone %s self-comparison only in CI", (gate) => {
  repo.write("package.json", '{"name":"app","private":true,"main":"index.ts"}');
  repo.write("index.ts", lines(20));
  repo.commit();
  const args = [gate, "--base", "HEAD"];
  expect(run(args).status).toBe(0);
  vi.stubEnv("CI", "true");
  const result = run(args);
  expect(result.status).toBe(2);
  expect(result.stderr).toContain("The comparison base is HEAD");
  expect(run([gate, "--base", "main"]).status).toBe(0);

  // An exact SHA forwarded by verify must survive a rewind without taking the merge base.
  const newer = repo.commit("new tip");
  repo.git("switch", "-q", "--detach", "HEAD^");
  expect(report([gate, "--base", newer], 0).summary).toContain(`(${newer.slice(0, 10)})`);
});

it.each(["head", "HEAD@{0 seconds ago}", "@{0 minutes ago}"])(
  "rejects size --base %s when Git resolves it to HEAD in CI",
  (ref) => {
    repo.commit();
    repo.commit();
    // Make lowercase head resolve on case-sensitive filesystems too.
    repo.git("tag", "head");
    vi.stubEnv("CI", "true");
    const result = run(["size", "--base", ref]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("The comparison base is HEAD");
  },
);

it.each(["size", "clones", "unused", "verify"])(
  "rejects a double-at reflog self-comparison in %s",
  (gate) => {
    config({ lint: false });
    repo.write("package.json", '{"name":"app","private":true,"main":"index.ts"}');
    repo.write("index.ts", lines(20));
    repo.commit();
    repo.write("big.ts", "// x\n".repeat(801));
    const head = repo.commit();
    const args = gate === "verify" ? [gate, "--ci"] : [gate];
    for (const ref of ["@@{0 seconds ago}", "@@{0}"]) {
      expect(repo.git("rev-parse", ref)).toBe(head);
      const result = run([...args, "--base", ref], true);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("The comparison base is HEAD");
    }
  },
);

it.each(["clones", "unused"])(
  "keeps the explicit %s integration ref across a branch push",
  (gate) => {
    repo.write("package.json", '{"name":"app","private":true,"main":"index.ts"}');
    repo.write("index.ts", lines(20));
    const target = repo.commit();
    repo.git("update-ref", "refs/remotes/origin/main", target);
    repo.write("big.ts", "// x\n".repeat(801));
    const before = repo.commit();
    repo.commit("push");
    push(before);
    const result = report([gate, "--base", "origin/main"], 1);
    expect(result.summary).toContain(`origin/main (${target.slice(0, 10)})`);
    expect(report([gate, "--base", before], 0).diagnostics).toEqual([]);
    expect(run([gate, "--base", "HEAD"], true).status).toBe(2);
    expect(run(["verify", "--ci", "--base", "origin/main"], true).status).toBe(2);
  },
);

it("accepts a historical reflog ref whose merge base is the checked-out release", () => {
  config({ lint: false });
  vi.stubEnv("GIT_COMMITTER_DATE", "2001-01-01T00:00:00Z");
  const release = repo.commit("release");
  vi.stubEnv("GIT_COMMITTER_DATE", "2001-01-02T00:00:00Z");
  const tip = repo.commit("later tip");
  vi.stubEnv("GIT_COMMITTER_DATE", undefined);
  repo.git("switch", "-q", "--detach", release);
  push("0".repeat(40), "refs/tags/v1");
  for (const ref of ["HEAD@{yesterday}", "@@{1}"]) {
    expect(repo.git("rev-parse", ref)).toBe(tip);
    expect(report(["size", "--base", ref], 0).base).toBe(release);
    expect(report(["verify", "--ci", "--base", ref], 0).base).toBe(release);
  }
});

it("accepts the upstream integration ref at HEAD in CI", () => {
  const head = repo.commit();
  repo.git("branch", "target");
  repo.git("branch", "--set-upstream-to=target");
  expect(report(["size", "--base", "@{upstream}"], 0).base).toBe(head);
});

it("keeps a historical HEAD reflog entry as a CI comparison base", () => {
  const base = repo.commit();
  repo.commit();
  expect(report(["size", "--base", "HEAD@{yesterday}"], 0).base).toBe(base);
});

it("passes the local HEAD comparison to a project command running size without flags", () => {
  config({ lint: false, extra: [{ id: "budget", run: `node "${cli}" size` }] });
  repo.commit();
  expect(verify(["--base", "HEAD", "--json"], 0).checks).toContainEqual(
    expect.objectContaining({ id: "extra/budget", status: "passed" }),
  );
});

it("passes the verified main tip to a project command running size without flags", () => {
  config({ lint: false, extra: [{ id: "budget", run: `node "${cli}" size` }] });
  const head = repo.commit();
  expect(report(["verify", "--ci", "--base", "main"], 0).checks).toContainEqual(
    expect.objectContaining({ id: "extra/budget", status: "passed" }),
  );
  vi.stubEnv("HARNESS_BASE_REF", head);
  expect(run(["size"], true).status).toBe(2);
  vi.stubEnv("OD_HARNESS_VERIFY_BASE_SHA", "f".repeat(40));
  expect(run(["size"], true).status).toBe(2);
  vi.stubEnv("OD_HARNESS_VERIFY_BASE_SHA", head);
  vi.stubEnv("HARNESS_BASE_REF", "main");
  expect(run(["size"], true).status).toBe(2);
});

it("still fails a project check on an empty comparison", () => {
  config({ lint: false, extra: [{ id: "build", run: "exit 1" }] });
  repo.commit();
  expect(report(["verify", "--ci", "--base", "main"], 1).checks).toContainEqual(
    expect.objectContaining({ id: "extra/build", status: "failed" }),
  );
});

it("compares a divergent release with its fork point and keeps topic changes", () => {
  const fork = writeState(true);
  repo.git("update-ref", "refs/remotes/origin/main", repo.commit("advance main"));
  repo.git("switch", "-q", "--detach", fork);
  writeState(false);
  expect(report(["verify", "--ci", "--base", "origin/main"], 1)).toMatchObject({
    base: fork,
    diagnostics: [
      { kind: "size-limit" },
      { kind: "suppression-growth" },
      { rule: "openapi-compat/removed-path" },
    ],
  });
});

it("refuses an absent or implicit self comparison in CI", () => {
  const head = repo.commit();
  repo.git("update-ref", "refs/remotes/origin/main", head);
  expect(run(["verify", "--ci"], true).status).toBe(2);
  for (const ref of [undefined, "", "HEAD", head, "origin/main"]) {
    vi.stubEnv("HARNESS_BASE_REF", ref);
    expect(run(["size"], true).status).toBe(2);
  }
});

it("keeps an exact manual SHA in verify children on a rewind", () => {
  const head = writeState(false);
  const base = writeState(true);
  repo.git("switch", "-q", "--detach", head);
  expect(report(["verify", "--ci", "--base-sha", base], 1).diagnostics).toHaveLength(3);
});

function removeObject(revision: string): void {
  const oid = repo.git("rev-parse", revision);
  repo.remove(`.git/objects/${oid.slice(0, 2)}/${oid.slice(2)}`);
}

it.each([
  { file: "package.json", args: ["ratchet"] },
  { file: "spec.json", args: ["openapi-compat"] },
])("fails closed on an unreadable $file blob", ({ file, args }) => {
  const base = writeState(true);
  repo.write(
    "oxlint-suppressions.json",
    '{"big.ts":{"no-console":{"count":1},"no-alert":{"count":1}}}',
  );
  repo.write(
    "spec.json",
    '{"openapi":"3.0.3","info":{"title":"Example","version":"1"},"paths":{}}',
  );
  repo.commit();
  const command = [...args, "--base", base];
  expect(run(command, true).status).toBe(1);
  removeObject(`${base}:${file}`);
  const broken = run(command, true);
  expect(broken.status).toBe(2);
  expect(broken.stderr).toContain(file);
  expect(run(["verify", "--ci", "--base", base], true).status).toBe(2);
});

it("rejects a directory with a trailing slash even when its only entry is a blob", () => {
  repo.write("dir/file.txt", "contents");
  const head = repo.commit();
  expect(() => showFile(repo.dir, head, "dir/")).toThrow(EnvironmentError);
});

it("distinguishes absent literal paths from missing trees, including parent paths", () => {
  repo.write("pkg/dir/one.json", "{}");
  repo.write("pnpm-workspace.yaml", "packages: []");
  const base = repo.commit();
  const cwd = path.join(repo.dir, "pkg");
  expect(showFile(cwd, base, "../pnpm-workspace.yaml")).toBe("packages: []");
  expect(showFile(cwd, base, "dir/*.json")).toBeNull();
  mkdirSync(path.join(cwd, "new"));
  expect(showFile(path.join(cwd, "new"), base, "package.json")).toBeNull();
  removeObject(`${base}:pkg/dir`);
  expect(() => showFile(cwd, base, "dir/one.json")).toThrow(/git/);
});
