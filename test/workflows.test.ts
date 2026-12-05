// The reusable gate parses as YAML, keeps the contract callers rely on, and its gate script runs
// the default gates through the package manager (executed here with stub binaries).
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parse } from "yaml";

const root = path.resolve(import.meta.dirname, "..");
const readWorkflow = (file: string): string =>
  readFileSync(path.join(root, ".github/workflows", file), "utf8");
const load = (file: string): Record<string, unknown> =>
  parse(readWorkflow(file), { strict: true, uniqueKeys: true }) as Record<string, unknown>;

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}

interface Input {
  type: string;
  required?: boolean;
  default?: unknown;
}

const gates = load("gates.yml") as {
  on: { workflow_call: { inputs: Record<string, Input> } };
  permissions: Record<string, string>;
  jobs: Record<string, { name: string; steps: Step[] }>;
};
const job = gates.jobs["harness-gates"];
const inputs = gates.on.workflow_call.inputs;

describe("gates.yml", () => {
  it("is a reusable workflow with one job named harness-gates", () => {
    expect(Object.keys(gates.jobs)).toEqual(["harness-gates"]);
    expect(job?.name).toBe("harness-gates");
    expect(gates.permissions).toEqual({ contents: "read" });
    expect(inputs["node-version-file"]?.default).toBe(".node-version");
    expect(inputs["fetch-depth"]?.default).toBe(0);
  });

  it("runs lint-scope, lint, size and ratchet by default, with clones and unused opt-in", () => {
    for (const gate of ["lint-scope", "lint", "size", "ratchet"]) {
      expect(inputs[gate], gate).toMatchObject({ type: "boolean", default: true });
    }
    // Off in v1: callers turn them on when they upgrade; on by default is for v2.
    for (const gate of ["clones", "unused"]) {
      expect(inputs[gate], gate).toMatchObject({ type: "boolean", default: false });
    }
    expect(inputs.commands).toMatchObject({ type: "string", default: "" });
    expect(inputs.commands?.required).not.toBe(true);
  });

  it("checks out, picks the package manager from the lockfile, sets up Node, installs, runs", () => {
    const steps = job?.steps ?? [];
    expect(steps[0]?.uses).toMatch(/^actions\/checkout@/);
    const script = steps.map((s) => s.run ?? "").join("\n");
    expect(script).toContain("pnpm-lock.yaml");
    expect(script).toContain("package-lock.json");
    expect(script).toContain("pnpm install --frozen-lockfile");
    expect(script).toContain("npm ci");
    expect(steps.find((s) => s.uses?.startsWith("pnpm/action-setup@"))?.if).toBe(
      "steps.pm.outputs.manager == 'pnpm'",
    );
    expect(
      steps.find((s) => s.uses?.startsWith("actions/setup-node@"))?.with?.["node-version-file"],
    ).toBeDefined();
    expect(steps.at(-1)?.name).toBe("Run gates");
  });

  it("pins every action to a commit SHA with the version in a comment", () => {
    const uses = [...readWorkflow("gates.yml").matchAll(/^\s*(?:- )?uses: (.+)$/gm)].map(
      (m) => m[1],
    );
    expect(uses).toHaveLength(3);
    for (const line of uses) expect(line).toMatch(/^[\w-]+\/[\w-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
  });
});

describe("gates.yml gate script", () => {
  const script = job?.steps.find((s) => s.name === "Run gates")?.run ?? "";
  const dir = mkdtempSync(path.join(tmpdir(), "od-harness-gates-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  // Stub package managers as exported bash functions (they win over PATH, so the real pnpm never
  // runs): log the command line, fail when it contains the word in $FAIL.
  const STUBS = `stub() {
  echo "$*" >> "$LOG"
  case " $* " in *" oxlint "*) echo "::error file=index.ts,line=2::Lint failure";; esac
  case " $* " in *" $FAIL "*) return 3;; esac
}
pnpm() { stub pnpm "$@"; }
npx() { stub npx "$@"; }
export -f stub pnpm npx
`;

  function runGates(
    env: Record<string, string>,
    cwd = root,
  ): {
    status: number;
    log: string[];
    summary: string;
    output: string;
  } {
    const id = String(Math.random()).slice(2);
    const log = path.join(dir, `log-${id}`);
    const summary = path.join(dir, `summary-${id}`);
    writeFileSync(log, "");
    writeFileSync(summary, "");
    const result = spawnSync("bash", ["-e", "-c", `${STUBS}${script}`], {
      cwd,
      encoding: "utf8",
      env: {
        PATH: "/usr/bin:/bin",
        LOG: log,
        FAIL: "no-such-tool",
        GITHUB_STEP_SUMMARY: summary,
        HARNESS_BASE_REF: "abc123",
        MANAGER: "pnpm",
        HARNESS_LINT_SCOPE: "true",
        HARNESS_LINT: "true",
        HARNESS_SIZE: "true",
        HARNESS_RATCHET: "true",
        HARNESS_CLONES: "true",
        HARNESS_UNUSED: "true",
        HARNESS_COMMANDS: "",
        ...env,
      },
    });
    return {
      status: result.status ?? 1,
      log: readFileSync(log, "utf8").trim().split("\n").filter(Boolean),
      summary: readFileSync(summary, "utf8"),
      output: result.stdout,
    };
  }

  it("runs the six gates through pnpm exec, then the extra commands", () => {
    const result = runGates({ HARNESS_COMMANDS: "# comment\n\n  pnpm test\n" });
    expect(result.status).toBe(0);
    expect(result.log).toEqual([
      "pnpm exec od-harness lint-scope",
      "pnpm exec oxlint --deny-warnings --format github",
      "pnpm exec od-harness size",
      "pnpm exec od-harness ratchet --base abc123",
      "pnpm exec od-harness clones --base abc123",
      "pnpm exec od-harness unused --base abc123",
      "pnpm test",
    ]);
    expect(result.summary).toContain("All commands passed.");
  });

  it("uses npx --no-install for npm and skips gates that are turned off", () => {
    const result = runGates({
      MANAGER: "npm",
      HARNESS_LINT_SCOPE: "false",
      HARNESS_SIZE: "false",
      HARNESS_CLONES: "false",
    });
    expect(result.log).toEqual([
      "npx --no-install oxlint --deny-warnings --format github",
      "npx --no-install od-harness ratchet --base abc123",
      "npx --no-install od-harness unused --base abc123",
    ]);
  });

  it("keeps going after a failure and fails the job, listing every failed command", () => {
    const result = runGates({ FAIL: "lint-scope", HARNESS_COMMANDS: "pnpm test" });
    expect(result.status).not.toBe(0);
    expect(result.log).toHaveLength(7);
    expect(result.summary).toContain("- `pnpm exec od-harness lint-scope`");
    expect(result.summary).not.toContain("ratchet");
  });

  it("annotates repository-relative paths and preserves lint failures from a working directory", () => {
    const result = runGates({ FAIL: "oxlint" }, path.join(root, "test"));
    expect(result.output).toContain("::error file=test/index.ts,line=2::Lint failure");
    expect(result.status).toBe(1);
    expect(result.log).toContain("pnpm exec od-harness size");
  });

  it("fails when nothing is left to run", () => {
    const result = runGates({
      HARNESS_LINT_SCOPE: "false",
      HARNESS_LINT: "false",
      HARNESS_SIZE: "false",
      HARNESS_RATCHET: "false",
      HARNESS_CLONES: "false",
      HARNESS_UNUSED: "false",
    });
    expect(result.status).not.toBe(0);
    expect(result.log).toEqual([]);
  });
});

describe("gates.yml messages", () => {
  it("asks for a .node-version without naming a Node version", () => {
    const script = (gates.jobs["harness-gates"]?.steps ?? []).map((s) => s.run ?? "").join("\n");
    const hint = script.split("\n").find((line) => line.includes("not found in"));
    expect(hint).toBeDefined();
    expect(hint).not.toMatch(/echo \d+/);
  });
});

describe("ci.yml", () => {
  it("allows only pull request events to cancel runs already in progress", () => {
    const ci = load("ci.yml") as { concurrency: Record<string, unknown> };
    expect(ci.concurrency["cancel-in-progress"]).toBe("${{ github.event_name == 'pull_request' }}");
  });

  it("runs this repository through its own gate", () => {
    const ci = load("ci.yml") as {
      jobs: Record<string, { uses: string; with: Record<string, unknown> & { commands: string } }>;
    };
    const gate = ci.jobs["harness-gates"];
    expect(gate?.uses).toBe("./.github/workflows/gates.yml");
    expect(gate?.with).toMatchObject({
      "lint-scope": false,
      size: false,
      ratchet: false,
      clones: false,
      unused: false,
    });
    expect(gate?.with.commands).toContain("pnpm check");
    expect(gate?.with.commands).toContain("node dist/cli.mjs lint-scope");
    for (const command of ["ratchet", "clones", "unused"]) {
      expect(gate?.with.commands).toContain(
        `node dist/cli.mjs ${command} --base "$HARNESS_BASE_REF"`,
      );
    }
  });
});
