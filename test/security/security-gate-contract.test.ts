// Security gate contract verification (G1-G6): validates workflow hygiene, SHA/digest pinning,
// .security configs, CODEOWNERS coverage, and AGENTS.md security redlines.
import { readFileSync } from "node:fs";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { checkCodeowners } from "../../src/cli/codeowners.ts";

const root = path.resolve(import.meta.dirname, "../..");
const read = (file: string): string => readFileSync(path.join(root, file), "utf8");

interface WorkflowStep {
  name?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
}

interface WorkflowJob {
  name?: string;
  "timeout-minutes"?: number;
  permissions?: Record<string, string>;
  container?: { image?: string };
  steps: WorkflowStep[];
}

interface SecurityWorkflow {
  name: string;
  on: Record<string, unknown>;
  permissions: Record<string, string>;
  jobs: Record<string, WorkflowJob>;
}

interface SemgrepConfig {
  rules: {
    id: string;
    languages: string[];
    severity: string;
    message: string;
  }[];
}

const workflowFile = ".github/workflows/security-gate.yml";
const workflowText = read(workflowFile);
const workflow = parseYaml(workflowText, {
  strict: true,
  uniqueKeys: true,
}) as SecurityWorkflow;

const REQUIRED_SEMGREP_RULE_IDS = [
  "forbid-node-vm",
  "forbid-child-process-shell-true",
  "forbid-raw-sql",
  "forbid-browser-no-sandbox",
  "forbid-worker-full-env-inherit",
  "require-ffmpeg-protocol-whitelist",
  "require-sharp-pixel-limit",
  "forbid-iframe-scripts-and-same-origin",
  "forbid-500-raw-error-message",
  "forbid-wildcard-postmessage",
];

describe("security-gate.yml contract", () => {
  it("defines G1-G4 required jobs with least-privilege permissions and timeouts", () => {
    expect(workflow.permissions).toEqual({});
    expect(Object.keys(workflow.jobs)).toEqual([
      "secret-scan",
      "static-security-rules",
      "security-contract-tests",
      "supply-chain-and-iac",
    ]);

    for (const [id, job] of Object.entries(workflow.jobs)) {
      expect(job.permissions, id).toEqual({ contents: "read" });
      expect(job["timeout-minutes"], id).toBeGreaterThan(0);
      expect(job.steps[0]?.uses, id).toMatch(/^actions\/checkout@/);
      expect(job.steps[0]?.with?.["persist-credentials"], id).toBe(false);
    }
  });

  it("pins every GitHub Action to a 40-char commit SHA and every container image to a SHA-256 digest", () => {
    const usesMatches = [...workflowText.matchAll(/^\s*(?:- )?uses: (.+)$/gm)].map(
      (match) => match[1] ?? "",
    );
    expect(usesMatches.length).toBeGreaterThanOrEqual(8);

    for (const ref of usesMatches) {
      if (ref.startsWith("docker://")) {
        expect(ref).toMatch(/^docker:\/\/[\w./-]+@sha256:[0-9a-f]{64}$/);
      } else {
        expect(ref).toMatch(/^[\w-]+\/[\w-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
      }
    }

    for (const [id, job] of Object.entries(workflow.jobs)) {
      if (job.container?.image !== undefined) {
        expect(job.container.image, id).toMatch(/^[\w./-]+@sha256:[0-9a-f]{64}$/);
        expect(job.container.image, id).not.toContain(":latest");
      }
    }
  });

  it("avoids GitHub expression template injection inside run scripts", () => {
    for (const [id, job] of Object.entries(workflow.jobs)) {
      for (const step of job.steps) {
        if (step.run !== undefined) {
          expect(step.run, `${id}:${step.name ?? "run"}`).not.toMatch(/\$\{\{/);
        }
      }
    }
  });
});

describe(".security configuration contract", () => {
  it("provides a valid gitleaks config extending defaults with dummy key allowlist", () => {
    const parsed = parseToml(read(".security/gitleaks.toml")) as {
      extend?: { useDefault?: boolean };
      allowlist?: { regexes?: string[] };
    };
    expect(parsed.extend?.useDefault).toBe(true);
    expect(parsed.allowlist?.regexes?.some((entry) => entry.includes("test_dummy_key_"))).toBe(
      true,
    );
  });

  it("provides all 10 baseline Semgrep ERROR rules", () => {
    const parsed = parseYaml(read(".security/semgrep-rules.yml"), {
      strict: true,
      uniqueKeys: true,
    }) as SemgrepConfig;
    const byId = new Map(parsed.rules.map((rule) => [rule.id, rule]));

    for (const id of REQUIRED_SEMGREP_RULE_IDS) {
      const rule = byId.get(id);
      expect(rule, id).toBeDefined();
      expect(rule?.severity, id).toBe("ERROR");
      expect(rule?.message.length ?? 0, id).toBeGreaterThan(10);
    }
  });

  it("provides the PR AI security audit prompt with PASS/BLOCK JSON contract", () => {
    const prompt = read(".security/ai-security-prompt.md");
    expect(prompt).toContain('"verdict": "PASS" | "BLOCK"');
    expect(prompt).toContain("CRITICAL");
    expect(prompt).toContain("HIGH");
  });
});

describe("G5 CODEOWNERS and G6 AGENTS.md contract", () => {
  it("covers all security gate files and sensitive runtime paths in CODEOWNERS", () => {
    const issues = checkCodeowners(root, [
      ".security/gitleaks.toml",
      ".security/semgrep-rules.yml",
      ".security/ai-security-prompt.md",
      ".github/workflows/security-gate.yml",
      "package.json",
      "pnpm-lock.yaml",
      "src/cli/child-env.ts",
      "src/hook/index.ts",
    ]);
    expect(issues).toEqual([]);
  });

  it("documents mandatory security coding redlines in AGENTS.md", () => {
    const agents = read("AGENTS.md");
    expect(agents).toContain("## Security coding redlines");
    expect(agents).toContain("node:vm");
    expect(agents).toContain("shell: true");
    expect(agents).toContain("security-waiver");
  });
});
