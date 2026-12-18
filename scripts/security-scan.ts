// One advisory request and one Trivy invocation per comparison. Only temporary inputs are
// combined. Never install from them or read audit exclusions from the candidate workspace.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseAllDocuments, stringify } from "yaml";

type Side = "base" | "head";
type Findings = Record<Side, Set<string>>;
interface Lock {
  importers: Record<string, { dependencies?: Record<string, { version: string }> }>;
  packages: Record<string, unknown>;
  snapshots: Record<string, unknown>;
}

export function combinedLock(inputs: Partial<Record<Side, string>>): Lock {
  const lock: Lock = { importers: {}, packages: {}, snapshots: {} };
  for (const [side, input] of Object.entries(inputs)) {
    // pnpm 12 puts the package manager in its own document before the workspace graph.
    const docs = parseAllDocuments(input);
    assert(
      docs.every((doc) => doc.errors.length === 0),
      "Invalid lockfile",
    );
    const projects = docs
      .map((doc) => doc.toJS())
      .filter((doc) => doc?.importers?.["."]?.dependencies);
    assert.equal(projects.length, 1, "Expected one project lockfile");
    const project = projects[0] as Lock;
    const version = project.importers["."]?.dependencies?.["semver"]?.version;
    assert(version && project.snapshots?.[`semver@${version}`], "Missing root semver dependency");
    for (const [path, importer] of Object.entries(project.importers)) {
      lock.importers[path === "." ? side : `${side}/${path}`] = importer;
    }
    for (const section of ["packages", "snapshots"] as const) {
      for (const [key, value] of Object.entries(project[section])) {
        assert(
          !Object.hasOwn(lock[section], key) || isDeepStrictEqual(lock[section][key], value),
          `Conflicting lockfile entries for ${key}`,
        );
        lock[section][key] = value;
      }
    }
    console.log(
      `${side}: ${Object.keys(project.importers).length} importers, root semver@${version}`,
    );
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
  const inputs: Partial<Record<Side, string>> = {};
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
    inputs[side] = readFileSync(join(dir, "pnpm-lock.yaml"), "utf8");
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
    return auditFindings(JSON.parse(result.stdout), result.status);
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
