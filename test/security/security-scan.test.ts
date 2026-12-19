import { spawnSync } from "node:child_process";
import { chmodSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createRepo, type TempRepo } from "../cli/repo.ts";
import {
  auditFindings,
  combinedLock,
  configFindings,
  introduced,
  retry,
} from "../../scripts/security-scan.ts";

const dep = (v: string) => ({
  from: "semver",
  resolved: "https://example.invalid/semver.tgz",
  version: v,
  path: "node_modules/semver",
});
function graph(side: string, version: string) {
  return [
    { path: "/trees/" + side, dependencies: { semver: dep("7.8.6") } },
    {
      path: "/trees/" + side + "/tools/parser",
      dependencies: {
        parser: {
          from: "parser",
          resolved: "https://example.invalid/parser.tgz",
          version: "1.0.0",
          path: "node_modules/parser",
          optionalDependencies: { semver: dep(version) },
        },
      },
    },
  ];
}

const clean = {
  metadata: { totalDependencies: 2, vulnerabilities: { high: 0, critical: 0 } },
  advisories: {},
};
const advisory = (paths: string[]) => ({
  metadata: { totalDependencies: 2, vulnerabilities: { high: 1, critical: 0 } },
  advisories: {
    "42": { severity: "high", module_name: "example", findings: [{ version: "1.0.0", paths }] },
  },
});
const control = {
  Target: "control/Dockerfile",
  Misconfigurations: [{ ID: "DS-0002", Status: "FAIL" }],
};

describe("production and config comparisons", () => {
  it("preserves changed transitive resolutions under the same parent version", () => {
    const lock = combinedLock({ base: graph("base", "7.8.6"), head: graph("head", "7.8.7") });
    expect(Object.keys(lock.importers)).toEqual(["base/0", "head/0", "head/1"]);
    expect(Object.keys(lock.snapshots)).toEqual(["semver@7.8.6", "parser@1.0.0", "semver@7.8.7"]);
    expect(lock.importers["head/1"]?.dependencies["semver"]?.version).toBe("7.8.7");
  });
  it("rejects empty and unresolved graphs", () => {
    expect(() => combinedLock({ head: [] })).toThrow("Missing root semver");
    expect(() => combinedLock({ head: graph("head", "") })).toThrow("Unresolved dependency");
  });
  it("recognizes clean output and reports existing issues without blocking", () => {
    expect(introduced(auditFindings(clean, 0))).toEqual([]);
    const both = auditFindings(advisory(["base>example", "head__tools__parser>example"]), 1);
    expect([...both.head]).toEqual(["npm 42 example@1.0.0"]);
    expect(introduced(both)).toEqual([]);
    expect(introduced(auditFindings(advisory(["base>example"]), 1))).toEqual([]);
  });
  it("blocks a new vulnerable package version under an existing advisory", () => {
    const report = advisory(["base>example"]);
    report.advisories["42"].findings.push({ version: "1.0.1", paths: ["head>example"] });
    expect(introduced(auditFindings(report, 1))).toEqual(["npm 42 example@1.0.1"]);
  });
  it("fails closed on missing data or tool failures", () => {
    expect(() => auditFindings(clean, 1)).toThrow("Unexpected audit exit");
    expect(() =>
      auditFindings({ ...clean, metadata: { ...clean.metadata, totalDependencies: 0 } }, 0),
    ).toThrow("Empty pnpm audit");
    expect(() => auditFindings({ ...advisory([]), advisories: {} }, 1)).toThrow(
      "Incomplete advisory",
    );
    expect(() => auditFindings(advisory(["unexpected"]), 1)).toThrow("Unknown audit importer");
    expect(() => configFindings({ Results: [] })).toThrow("positive control");
  });
  it("compares config failures separately from the mandatory positive control", () => {
    const head = { ...control, Target: "head/Dockerfile" };
    const base = { ...control, Target: "base/Dockerfile" };
    expect(introduced(configFindings({ Results: [control, base, head] }))).toEqual([]);
    expect(introduced(configFindings({ Results: [control, head] }))).toHaveLength(1);
  });
  it("bounds retries and propagates persistent errors", () => {
    const scan = vi.fn<() => never>(() => {
      throw new Error("registry unavailable");
    });
    expect(() => retry(scan)).toThrow("registry unavailable");
    expect(scan).toHaveBeenCalledTimes(3);
  });
});

// The workflow runs on Ubuntu. Keep Git, tar and the CLI real. Only the two networked
// scanner commands are replaced, so these tests observe the final process exit status.
describe.skipIf(process.platform === "win32")("security scan CLI", () => {
  let repo: TempRepo;
  let base: string;

  beforeAll(() => {
    repo = createRepo();
    base = repo.commit("base");
    repo.commit("candidate");
    repo.write(
      "pnpm",
      `#!/usr/bin/env node
if (process.argv[2] === "list") {
  const path = process.cwd();
  const dependencies = JSON.parse(path.endsWith("/base") ? process.env.BASE : process.env.HEAD);
  console.log(JSON.stringify([{path, dependencies}]));
} else if (process.argv[2] === "audit") {
  console.log(process.env.AUDIT);
  process.exitCode = Number(process.env.AUDIT_STATUS);
} else {
  process.exitCode = 2;
}
`,
    );
    repo.write(
      "trivy",
      `#!/bin/sh
printf '%s\\n' "$TRIVY"
exit "$TRIVY_STATUS"
`,
    );
    for (const tool of ["pnpm", "trivy"]) chmodSync(join(repo.dir, tool), 0o755);
  });
  afterAll(() => repo.cleanup());

  function scan(
    mode: "compare" | "report",
    paths: string[],
    targets: string[],
    toolFailure = false,
  ) {
    const semver = dep("7.8.6");
    const head = {
      semver,
      example: {
        from: "example",
        version: "1.0.0",
        resolved: "https://example.invalid/example.tgz",
      },
    };
    const newDependency = paths.length > 0 && !paths.some((path) => path.startsWith("base__"));
    const cli = resolve(import.meta.dirname, "../../scripts/security-scan.ts");
    const result = spawnSync(process.execPath, [cli, mode, ...(mode === "compare" ? [base] : [])], {
      cwd: repo.dir,
      encoding: "utf8",
      timeout: 30_000,
      env: {
        PATH: [repo.dir, dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter),
        TMPDIR: repo.dir,
        BASE: JSON.stringify(newDependency ? { semver } : head),
        HEAD: JSON.stringify(head),
        AUDIT: JSON.stringify(paths.length ? advisory(paths) : clean),
        AUDIT_STATUS: paths.length ? "1" : "0",
        TRIVY: JSON.stringify({
          Results: [control, ...targets.map((Target) => ({ ...control, Target }))],
        }),
        TRIVY_STATUS: toolFailure ? "2" : "0",
      },
    });
    if (result.error) throw result.error;
    return result;
  }

  it("blocks a new high advisory even when configuration is clean", () => {
    const result = scan("compare", ["head__0>example"], []);
    expect(result.stdout).toContain("New npm 42 example@1.0.0");
    expect(result.status, result.stderr).toBe(1);
  });
  it("blocks a new configuration finding even when the audit is clean", () => {
    const result = scan("compare", [], ["head/Dockerfile"]);
    expect(result.stdout).toContain("New Trivy DS-0002 Dockerfile");
    expect(result.status, result.stderr).toBe(1);
  });
  it("reports existing findings without blocking the PR", () => {
    const result = scan(
      "compare",
      ["base__0>example", "head__0>example"],
      ["base/Dockerfile", "head/Dockerfile"],
    );
    expect(result.stdout).toContain("Existing npm 42");
    expect(result.stdout).toContain("Existing Trivy DS-0002");
    expect(result.status, result.stderr).toBe(0);
  });
  it("reports current findings on main without blocking", () => {
    const result = scan("report", ["head__0>example"], ["head/Dockerfile"]);
    expect(result.stdout).toContain("Current npm 42");
    expect(result.stdout).toContain("Current Trivy DS-0002");
    expect(result.status, result.stderr).toBe(0);
  });
  it("fails on scanner errors even in report mode", () => {
    const result = scan("report", [], [], true);
    expect(result.stderr).toContain("Trivy config scan failed");
    expect(result.status).toBe(1);
  });
});
