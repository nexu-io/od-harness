import { describe, expect, it, vi } from "vitest";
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
