// The workflow lint (actionlint and zizmor on PRs that change .github) and the Dependabot
// configuration that keeps the pinned action SHAs current.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const root = path.resolve(import.meta.dirname, "..");
const read = (file: string): string => readFileSync(path.join(root, file), "utf8");
const load = <T>(file: string): T => parse(read(file), { strict: true, uniqueKeys: true }) as T;

interface Step {
  name?: string;
  uses?: string;
  if?: string;
  with?: Record<string, unknown>;
}

const file = ".github/workflows/workflow-lint.yml";
const text = read(file);
const lint = load<{
  on: Record<string, unknown>;
  permissions: Record<string, string>;
  jobs: Record<string, { permissions: Record<string, string>; steps: Step[] }>;
}>(file);
const step = (name: string): Step | undefined =>
  lint.jobs["workflow-lint"]?.steps.find((s) => s.name === name);

describe("workflow-lint.yml", () => {
  it("runs on pull requests that change the GitHub configuration", () => {
    expect(lint.on).toEqual({ pull_request: { paths: [".github/**"] } });
  });

  it("runs actionlint and zizmor in one GitHub-hosted job with read access to the contents only", () => {
    expect(lint.permissions).toEqual({});
    expect(Object.keys(lint.jobs)).toEqual(["workflow-lint"]);
    for (const job of Object.values(lint.jobs)) {
      expect(job).toHaveProperty("runs-on", "ubuntu-24.04");
      expect(job.permissions).toEqual({ contents: "read" });
      expect(job.steps[0]?.uses).toMatch(/^actions\/checkout@/);
      expect(job.steps[0]?.with).toEqual({ "persist-credentials": false });
    }
    // A failing actionlint must not hide zizmor's findings.
    expect(step("zizmor")?.if).toBe("${{ !cancelled() }}");
  });

  it("pins every action to a commit SHA and the actionlint image to a digest", () => {
    const uses = [...text.matchAll(/^\s*(?:- )?uses: (.+)$/gm)].map((m) => m[1] ?? "");
    const actions = uses.filter((u) => !u.startsWith("docker://"));
    expect(actions).toHaveLength(2);
    for (const line of actions) {
      expect(line).toMatch(/^[\w-]+\/[\w-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
    }
    expect(step("actionlint")?.uses).toMatch(/^docker:\/\/rhysd\/actionlint@sha256:[0-9a-f]{64}$/);
  });

  it("pins the zizmor version and reports through annotations, not code scanning", () => {
    expect(step("zizmor")?.with).toEqual({
      version: expect.stringMatching(/^\d+\.\d+\.\d+$/) as unknown,
      "advanced-security": false,
      annotations: true,
    });
  });

  it("ignores zizmor findings only by file and line, in workflows that exist", () => {
    const config = load<{ rules: Record<string, { ignore: string[] }> }>(".github/zizmor.yml");
    for (const [rule, { ignore }] of Object.entries(config.rules)) {
      for (const entry of ignore) {
        expect(entry, rule).toMatch(/^[\w-]+\.yml:\d+$/);
        expect(existsSync(path.join(root, ".github/workflows", entry.split(":")[0] ?? ""))).toBe(
          true,
        );
      }
    }
  });
});

describe("zizmor.yml", () => {
  it("ignores self-repository only on the lines that call a workflow of this repository with ./", () => {
    const config = load<{ rules: Record<string, { ignore: string[] }> }>(".github/zizmor.yml");
    for (const entry of config.rules["self-repository"]?.ignore ?? []) {
      const [workflow = "", line = "0"] = entry.split(":");
      const source = read(path.join(".github/workflows", workflow)).split("\n")[Number(line) - 1];
      expect(source, entry).toMatch(/^\s*(?:- )?uses: \.\//);
    }
  });
});

describe("dependabot.yml", () => {
  it("updates GitHub Actions once a week, and nothing else", () => {
    const config = load<{ version: number; updates: Record<string, unknown>[] }>(
      ".github/dependabot.yml",
    );
    expect(config.version).toBe(2);
    expect(config.updates).toHaveLength(1);
    expect(config.updates[0]).toMatchObject({
      "package-ecosystem": "github-actions",
      directory: "/",
      schedule: { interval: "weekly" },
    });
  });
});
