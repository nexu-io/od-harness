// One advisory request and one Trivy invocation per comparison. Only temporary inputs are
// combined. Never install from them or read audit exclusions from the candidate workspace.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";

type Side = "base" | "head";
type Findings = Record<Side, Set<string>>;
interface Project {
  path: string;
  dependencies?: Record<string, Package>;
  optionalDependencies?: Record<string, Package>;
}
interface Package extends Project {
  resolved: string;
  from: string;
  version: string;
}
type Graphs = Partial<Record<Side, Project[]>>;
interface Lock {
  importers: Record<
    string,
    { dependencies: Record<string, { specifier: string; version: string }> }
  >;
  packages: Record<string, object>;
  snapshots: Record<string, object>;
}

// Let pnpm resolve each side independently. Even the same parent version can resolve to
// different children. The advisory API needs only unique package/version pairs per side.
export function combinedLock(inputs: Graphs): Lock {
  const lock: Lock = { importers: {}, packages: {}, snapshots: {} };
  for (const [side, projects] of Object.entries(inputs)) {
    const root = projects.find(
      (project) => project.dependencies?.["semver"] && project.path.endsWith("/" + side),
    );
    const semver = root?.dependencies?.["semver"]?.version;
    assert(semver, "Missing root semver dependency");
    const versions = new Map<string, Set<string>>();
    function visit(project: Project): void {
      for (const child of [
        ...Object.values(project.dependencies ?? {}),
        ...Object.values(project.optionalDependencies ?? {}),
      ]) {
        const { from, version } = child;
        assert(from && version && child.resolved, "Unresolved dependency");
        const seen = versions.get(from) ?? new Set<string>();
        if (!seen.has(version)) {
          // Separate importers let pnpm audit multiple versions of the same package.
          const importer = (lock.importers[side + "/" + seen.size] ??= {
            dependencies: Object.create(null),
          });
          importer.dependencies[from] = { specifier: version, version };
          lock.packages[from + "@" + version] = { resolution: { tarball: child.resolved } };
          lock.snapshots[from + "@" + version] = {};
          seen.add(version);
          versions.set(from, seen);
        }
        // Repeated nodes may have different peer contexts. pnpm truncates cycles.
        visit(child);
      }
    }
    for (const project of projects) visit(project);
    const count = [...versions.values()].reduce((sum, set) => sum + set.size, 0);
    console.log(`${side}: ${projects.length} importers, ${count} packages, root semver@${semver}`);
  }
  return lock;
}

interface Audit {
  metadata: { totalDependencies: number; vulnerabilities: { high: number; critical: number } };
  advisories: Record<
    string,
    {
      severity: string;
      module_name: string;
      findings: { version: string; paths: string[] }[];
    }
  >;
}

export function auditFindings(report: Audit, status: number | null): Findings {
  const {
    totalDependencies,
    vulnerabilities: { high, critical },
  } = report.metadata;
  assert(Number.isInteger(totalDependencies) && totalDependencies > 0, "Empty pnpm audit");
  assert([high, critical].every((n) => Number.isInteger(n) && n >= 0));
  const entries = Object.entries(report.advisories);
  assert.equal(entries.length > 0, high + critical > 0, "Incomplete advisory data");
  assert.equal(status, entries.length ? 1 : 0, "Unexpected audit exit code");
  const issues: Findings = { base: new Set(), head: new Set() };
  for (const [id, advisory] of entries) {
    assert(
      ["high", "critical"].includes(advisory.severity) &&
        advisory.module_name &&
        advisory.findings.length,
    );
    for (const { version, paths } of advisory.findings) {
      assert(version && paths.length);
      for (const path of paths) {
        const side = /^(base|head)(?:__|>)/.exec(path)?.[1];
        assert(side === "base" || side === "head", "Unknown audit importer");
        issues[side].add(`npm ${id} ${advisory.module_name}@${version}`);
      }
    }
  }
  console.log(
    `pnpm audit: ${totalDependencies} production dependencies, ${high} high, ${critical} critical`,
  );
  return issues;
}

interface Trivy {
  Results: {
    Target: string;
    Misconfigurations?: { ID: string; Status: string; CauseMetadata?: { Resource?: string } }[];
  }[];
}

export function configFindings(report: Trivy): Findings {
  const issues: Findings = { base: new Set(), head: new Set() };
  let control = false;
  let targets = 0;
  for (const result of report.Results) {
    const [side, ...path] = result.Target.split("/");
    assert(side === "base" || side === "head" || side === "control");
    if (side === "head") targets++;
    for (const check of result.Misconfigurations ?? []) {
      assert(
        check.ID && ["FAIL", "PASS", "EXCEPTION"].includes(check.Status),
        "Malformed Trivy check",
      );
      if (check.Status !== "FAIL") continue;
      if (side === "control") {
        if (result.Target === "control/Dockerfile" && check.ID === "DS-0002") control = true;
      } else {
        issues[side].add(
          `Trivy ${check.ID} ${path.join("/")} ${check.CauseMetadata?.Resource ?? ""}`,
        );
      }
    }
  }
  assert(control, "Trivy missed the Dockerfile positive control");
  console.log(
    `Trivy DS-0002 detected on control. Candidate config targets: ${targets || "N/A (no supported files)"}`,
  );
  return issues;
}

export function retry<T>(scan: () => T): T {
  for (let attempt = 1; ; attempt++) {
    try {
      return scan();
    } catch (error) {
      if (attempt === 3) throw error;
      console.warn(`Scan failed on attempt ${attempt}, retrying`);
    }
  }
}

export function introduced({ base, head }: Findings): string[] {
  return [...head].filter((issue) => !base.has(issue));
}

function run(root: string, base: string | undefined): void {
  const inputs: Graphs = {};
  const tree = join(root, "trees");
  mkdirSync(join(tree, "control"), { recursive: true });
  writeFileSync(join(tree, "control/Dockerfile"), "FROM alpine:3.22\n");
  const maxBuffer = 32 * 1024 * 1024;
  for (const [side, ref] of [
    ["base", base],
    ["head", "HEAD"],
  ] as const) {
    if (!ref) continue;
    const dir = join(tree, side);
    mkdirSync(dir);
    const input = execFileSync("git", ["archive", ref], { maxBuffer });
    execFileSync("tar", ["-x", "-C", dir], { input });
    inputs[side] = retry(() =>
      JSON.parse(
        execFileSync(
          "pnpm",
          ["list", "--recursive", "--prod", "--lockfile-only", "--depth", "Infinity", "--json"],
          { cwd: dir, maxBuffer, timeout: 120000, encoding: "utf8" },
        ),
      ),
    );
  }
  const lock = combinedLock(inputs);
  writeFileSync(join(root, "pnpm-lock.yaml"), stringify({ lockfileVersion: "9.0", ...lock }));
  const options = { cwd: root, timeout: 120000, maxBuffer, encoding: "utf8" } as const;
  const audit = retry(() => {
    const result = spawnSync("pnpm", ["audit", "--prod", "--audit-level=high", "--json"], options);
    if (result.error) throw result.error;
    assert(
      result.stdout.includes('"advisories"'),
      "pnpm audit failed to return an advisory report",
    );
    const report = JSON.parse(result.stdout) as Audit;
    assert.equal(
      report.metadata.totalDependencies,
      Object.keys(lock.packages).length,
      "Incomplete audit coverage",
    );
    return auditFindings(report, result.status);
  });
  const config = retry(() => {
    const result = spawnSync(
      "trivy",
      [
        "config",
        "--format",
        "json",
        "--severity",
        "HIGH,CRITICAL",
        "--skip-version-check",
        "--include-non-failures",
        "trees",
      ],
      options,
    );
    if (result.error) throw result.error;
    assert.equal(result.status, 0, "Trivy config scan failed");
    assert(
      !/falling back to embedded|\bERROR\b/i.test(result.stderr),
      "Trivy policy or scan failure",
    );
    return configFindings(JSON.parse(result.stdout));
  });
  for (const issues of [audit, config]) {
    for (const issue of issues.head)
      console.log(issues.base.has(issue) ? "Existing" : base ? "New" : "Current", issue);
    if (base && introduced(issues).length) process.exitCode = 1;
  }
}

if (import.meta.main) {
  const [mode, sha] = process.argv.slice(2);
  assert(
    mode === "report" || (mode === "compare" && /^[a-f0-9]{40}$/.test(sha ?? "")),
    "Expected report or compare BASE_SHA",
  );
  const root = mkdtempSync(join(tmpdir(), "security-scan-"));
  try {
    run(root, mode === "compare" ? sha : undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
