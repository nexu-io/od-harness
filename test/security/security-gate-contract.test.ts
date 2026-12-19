import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { matchesGlob, resolve } from "node:path";
import { parse as parseToml } from "smol-toml";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const read = (file: string): string =>
  readFileSync(resolve(import.meta.dirname, "../..", file), "utf8");
type Image = string | { image: string };
interface Step {
  uses?: string;
  run?: string;
  if?: string;
  "continue-on-error"?: boolean;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
}
interface Job extends Step {
  "runs-on": string;
  name: string;
  permissions: Record<string, string>;
  "timeout-minutes": number;
  container?: Image;
  services?: Record<string, Image>;
  steps: Step[];
}
interface Workflow {
  on: Record<string, { branches: string[] }>;
  permissions: Record<string, string>;
  jobs: Record<string, Job>;
}

const workflow = parse(read(".github/workflows/security-gate.yml"), {
  strict: true,
  uniqueKeys: true,
}) as Workflow;
const imageName = (image: Image): string => (typeof image === "string" ? image : image.image);
const digest = /^[\w./:-]+@sha256:[a-f0-9]{64}$/;

function checkRefs(job: Partial<Job>): void {
  for (const image of [job.container, ...Object.values(job.services ?? {})]) {
    if (image !== undefined) assert.match(imageName(image), digest);
  }
  for (const item of [job, ...(job.steps ?? [])]) {
    if (item.uses?.startsWith("actions/checkout@")) {
      assert.equal(item.with?.["persist-credentials"], false);
      assert.equal(item.with?.["ref"], undefined);
    }
    if (item.uses !== undefined) {
      if (item.uses.startsWith("docker://")) assert.match(item.uses.slice(9), digest);
      else assert.match(item.uses, /^[\w.-]+\/[\w./-]+@[a-f0-9]{40}$/);
    }
    assert.equal(item["continue-on-error"] ?? false, false);
    if (item !== job) assert.equal(item.if, undefined);
    if (item.run)
      assert.doesNotMatch(
        item.run.replaceAll("2>&1", ""),
        /\$\{\{|\|\||\bexit\s+0\b|set\s+\+e|[;&]|\|/,
      );
  }
}

function action(job: Job, name: string): Step {
  const step = job.steps.find((entry) => entry.uses?.startsWith(name + "@"));
  assert(step, `Missing ${name}`);
  return step;
}

function required(w: Workflow, id: string, name: string, event?: string): Job {
  const job = w.jobs[id];
  assert(job, `Missing ${id}`);
  assert.equal(job.name, name);
  assert.equal(job.if, event ? `github.event_name == '${event}'` : undefined);
  assert(!("needs" in job));
  const checkout = action(job, "actions/checkout");
  assert(
    job.steps.indexOf(checkout) <
      job.steps.findIndex((step) => step.run || step.uses?.startsWith("docker://")),
  );
  return job;
}

const commands = (job: Job): string[] =>
  job.steps.flatMap((step) =>
    (step.run ?? "")
      .replaceAll(/\\\r?\n/g, " ")
      .split(/\r?\n/)
      .map((line) => line.trim().replaceAll(/\s+/g, " ")),
  );

function checkWorkflow(w: Workflow): void {
  assert.deepEqual(w.permissions, {});
  assert.deepEqual(
    {
      ...w.on,
      pull_request: {
        ...w.on["pull_request"],
        branches: w.on["pull_request"]?.branches.toSorted(),
      },
    },
    { pull_request: { branches: ["main", "release/*"] }, push: { branches: ["main"] } },
  );
  for (const job of Object.values(w.jobs)) {
    assert.equal(job["runs-on"], "blacksmith-4vcpu-ubuntu-2404");
    assert.deepEqual(job.permissions, { contents: "read" });
    assert(job["timeout-minutes"] > 0 && job["timeout-minutes"] <= 15);
    checkRefs(job);
  }

  const secrets = required(w, "secret-scan", "G1 · Secret Scan");
  assert.equal(action(secrets, "actions/checkout").with?.["fetch-depth"], 0);
  const secretStep = secrets.steps.find((step) => step.run?.includes("docker run "));
  const image = secretStep?.env?.["IMAGE"] ?? "";
  assert.match(image, digest);
  assert(image.startsWith("zricethezav/gitleaks@"));
  assert.match(
    secretStep?.env?.["RANGE"] ?? "",
    /github\.event_name == 'pull_request' && format\('\{0\}\.\.\{1\}', github\.event\.pull_request\.base\.sha, github\.event\.pull_request\.head\.sha\) \|\| '--all'/,
  );
  const secretArgs = commands(secrets).find((line) => line.startsWith("docker run ")) ?? "";
  assert.match(secretArgs, /--config\s+\.security\/gitleaks\.toml\s/);
  assert.match(secretArgs, /--redact\b/);
  assert.doesNotMatch(secretArgs, /--verbose|--exit-code|--no-git/);
  assert.match(secretArgs, /--log-opts="[^"]*\$RANGE"/);
  assert(secretArgs.includes('"$IMAGE" git '));
  assert(secretArgs.includes('"$GITHUB_WORKSPACE:/repo:ro"'));
  assert(secretArgs.includes("GIT_CONFIG_KEY_0=safe.directory -e GIT_CONFIG_VALUE_0=/repo"));
  assert(secretStep?.run?.includes("[1-9][0-9]* commits? scanned"));

  const semgrep = required(w, "static-security-rules", "G2 · Semgrep Security Rules");
  assert(semgrep.container && imageName(semgrep.container).startsWith("semgrep/semgrep@"));
  const scans = commands(semgrep)
    .filter((line) => line.startsWith("semgrep scan "))
    .map((line) => line.split(" "));
  for (const target of ['"$cases/src/cli/sample.ts"', '"$cases/src/hook/sample.js"']) {
    assert(
      scans.some(
        (args) => args.includes(target) && args.includes("--test") && args.includes("--strict"),
      ),
    );
  }
  assert(
    scans.some(
      (args) =>
        ["--error", "src", "test"].every((flag) => args.includes(flag)) &&
        !args.includes("--test") &&
        !args.includes("--exclude"),
    ),
  );
  for (const args of scans) {
    assert.equal(args[args.indexOf("--config") + 1], ".security/semgrep-rules.yml");
    assert(args.includes("--metrics=off"));
  }

  const tests = required(w, "security-contract-tests", "G3 · Security Contract & Regression Tests");
  assert(commands(tests).includes("pnpm exec vitest run test/security/"));
  const compare = required(
    w,
    "supply-chain-and-iac",
    "G4 · Supply Chain & IaC Gate",
    "pull_request",
  );
  const report = required(w, "supply-chain-report", "Main supply chain and IaC report", "push");
  for (const job of [tests, compare, report]) {
    assert(commands(job).some((line) => /^pnpm install --frozen-lockfile\b/.test(line)));
    action(job, "pnpm/action-setup");
    action(job, "actions/setup-node");
    if (job !== tests)
      assert.match(
        String(action(job, "aquasecurity/setup-trivy").with?.["version"]),
        /^v\d+\.\d+\.\d+$/,
      );
  }
  assert.equal(action(compare, "actions/checkout").with?.["fetch-depth"], 0);
  const gate = compare.steps.find(
    (step) => step.run?.trim() === 'node scripts/security-scan.ts compare "$BASE_SHA"',
  );
  assert.equal(gate?.env?.["BASE_SHA"], "${{ github.event.pull_request.base.sha }}");
  assert(commands(report).includes("node scripts/security-scan.ts report"));
}

describe("security workflow", () => {
  it("enforces the checked-in workflow without rewriting its triggers", () => {
    expect(() => checkWorkflow(workflow)).not.toThrow();
  });
  it("enforces the gate independently of job and branch ordering", () => {
    const copy = structuredClone(workflow);
    copy.jobs = Object.fromEntries(Object.entries(copy.jobs).toReversed());
    const pr = copy.on["pull_request"];
    assert(pr);
    pr.branches = pr.branches.toReversed();
    expect(() => checkWorkflow(copy)).not.toThrow();
  });
  const mutations: [string, (w: Workflow, secrets: Job, scan: Step, gate: Step) => void][] = [
    [
      "missing PR trigger",
      (w) => {
        delete w.on["pull_request"];
      },
    ],
    [
      "missing release branches",
      (w) => {
        w.on["pull_request"] = { branches: ["main"] };
      },
    ],
    [
      "PR path filters",
      (w) => {
        const trigger = w.on["pull_request"];
        assert(trigger);
        Object.assign(trigger, { paths: ["docs/**"] });
      },
    ],
    [
      "PR event type filters",
      (w) => {
        const trigger = w.on["pull_request"];
        assert(trigger);
        Object.assign(trigger, { types: ["closed"] });
      },
    ],
    [
      "privileged events",
      (w) => {
        w.on["pull_request_target"] = { branches: ["main"] };
      },
    ],
    [
      "wrong branch",
      (w) => {
        w.on["push"] = { branches: ["staging"] };
      },
    ],
    [
      "write permissions",
      (_, job) => {
        job.permissions["contents"] = "write";
      },
    ],
    [
      "partial history",
      (_, job) => {
        action(job, "actions/checkout").with = { "persist-credentials": false };
      },
    ],
    [
      "empty secret scan",
      (_, job) => {
        const step = job.steps.find((entry) => entry.env?.["RANGE"]);
        assert(step?.run);
        step.run = step.run.replace("[1-9]", "[0-9]");
      },
    ],
    [
      "stored credentials",
      (_, job) => {
        job.steps.push({ uses: action(job, "actions/checkout").uses ?? "" });
      },
    ],
    [
      "floating action",
      (_, job) => {
        action(job, "actions/checkout").uses = "actions/checkout@main";
      },
    ],
    [
      "nonblocking scan",
      (_, __, scan) => {
        scan.run = scan.run?.replace("--error", "") ?? "";
      },
    ],
    [
      "missing tests",
      (_, __, scan) => {
        scan.run = scan.run?.replace(/\btest\b/, "") ?? "";
      },
    ],
    [
      "swallowed errors",
      (_, __, scan) => {
        scan.run += " || true";
      },
    ],
    [
      "conditional step",
      (_, __, scan) => {
        scan.if = "false";
      },
    ],
    [
      "optional job",
      (_, job) => {
        job["continue-on-error"] = true;
      },
    ],
    [
      "audit bypass",
      (_, __, ___, gate) => {
        gate.run = "node scripts/security-scan.ts report";
      },
    ],
    [
      "untrusted base",
      (_, __, ___, gate) => {
        gate.env = { BASE_SHA: "${{ github.sha }}" };
      },
    ],
  ];
  it.each(mutations)("rejects %s", (_, mutate) => {
    const copy = structuredClone(workflow);
    const secrets = copy.jobs["secret-scan"];
    const scan = copy.jobs["static-security-rules"]?.steps.find((step) =>
      step.run?.includes("--error"),
    );
    const gate = copy.jobs["supply-chain-and-iac"]?.steps.find((step) => step.env?.["BASE_SHA"]);
    assert(secrets && scan && gate);
    mutate(copy, secrets, scan, gate);
    expect(() => checkWorkflow(copy)).toThrow(assert.AssertionError);
  });
  it.each([
    { container: "example:latest" },
    { container: { image: "example:latest" } },
    { services: { db: "postgres:latest" } },
    { services: { db: { image: "postgres:latest" } } },
    { uses: "org/project/.github/workflows/run.yml@main" },
    { steps: [{ uses: "docker://example:latest" }] },
  ])("rejects floating references in %j", (job) => {
    expect(() => checkRefs(job)).toThrow(assert.AssertionError);
  });
});

function checkOwners(source: string): void {
  const entries = source.split(/\r?\n/).map((line) => line.replace(/#.*/, "").trim().split(/\s+/));
  for (const file of [
    ".security/gitleaks.toml",
    ".security/semgrep-rules.yml",
    ".security/semgrep.fixture",
    ".security/ai-security-prompt.md",
    ".semgrepignore",
    ".github/workflows/security-gate.yml",
    ".github/CODEOWNERS",
    "test/security/security-gate-contract.test.ts",
    "test/security/regression.test.ts",
    "test/security/security-scan.test.ts",
    "scripts/security-scan.ts",
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "src/cli/child-env.ts",
    "src/cli/codex-sandbox.ts",
    "src/hook/runtime/reviewer.ts",
    "AGENTS.md",
  ]) {
    const effective = entries.findLast(
      ([pattern]) => pattern && (pattern === "*" || matchesGlob(file, pattern.replace(/^\//, ""))),
    );
    assert(effective && effective[0] !== "*", file);
    assert.deepEqual(effective.slice(1), ["@heggria"], file);
  }
}

describe("security configurations", () => {
  it("requires explicit effective owners, including the checks themselves", () => {
    const owners = read(".github/CODEOWNERS");
    expect(() => checkOwners(owners)).not.toThrow();
    expect(() => checkOwners("* @heggria")).toThrow(assert.AssertionError);
    expect(() => checkOwners(owners + "\ntest/security/** @other")).toThrow(assert.AssertionError);
  });
  it("keeps default secret checks and limits the vm exception to the launcher test", () => {
    expect(parseToml(read(".security/gitleaks.toml"))).toEqual({
      title: expect.any(String),
      extend: { useDefault: true },
    });
    const { rules } = parse(read(".security/semgrep-rules.yml")) as {
      rules: { id: string; severity: string; paths: unknown }[];
    };
    expect(rules.map((rule) => rule.id)).toEqual(
      expect.arrayContaining([
        "forbid-node-vm",
        "forbid-child-process-shell-true",
        "forbid-child-process-full-env",
      ]),
    );
    for (const rule of rules) expect(rule.severity).toBe("ERROR");
    expect(rules.find((rule) => rule.id === "forbid-node-vm")?.paths).toEqual({
      exclude: ["/test/hook-wiring/launcher.test.ts"],
    });
  });
});

it("provides a machine-readable manual review example and links the author guidance", () => {
  const example = /\x60{3}json\s+([\s\S]*?)\x60{3}/.exec(
    read(".security/ai-security-prompt.md"),
  )?.[1];
  assert(example);
  const review = JSON.parse(example);
  expect(["PASS", "BLOCK"]).toContain(review.verdict);
  expect(review.verdict === "BLOCK").toBe(review.findings.length > 0);
  for (const finding of review.findings) expect(["HIGH", "CRITICAL"]).toContain(finding.severity);
  expect(read("AGENTS.md")).toContain(".github/security-gate.md");
});
