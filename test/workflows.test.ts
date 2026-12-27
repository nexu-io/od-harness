// The reusable gate parses as YAML, keeps the contract callers rely on, and its gate script runs
// the default gates through the package manager (executed here with stub binaries).
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { createRepo } from "./cli/repo.ts";

const root = path.resolve(import.meta.dirname, "..");
const readWorkflow = (file: string): string =>
  readFileSync(path.join(root, ".github/workflows", file), "utf8");
const load = (file: string): Record<string, unknown> =>
  parse(readWorkflow(file), { strict: true, uniqueKeys: true }) as Record<string, unknown>;

interface Step {
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  "continue-on-error"?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}

interface Input {
  type: string;
  required?: boolean;
  default?: unknown;
}

const gates = load("gates.yml") as {
  on: {
    workflow_call: { inputs: Record<string, Input>; outputs: Record<string, { value: string }> };
  };
  permissions: Record<string, string>;
  jobs: Record<string, { name: string; steps: Step[]; outputs: Record<string, string> }>;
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
    for (const gate of ["clones", "unused", "openapi-compat"]) {
      expect(inputs[gate], gate).toMatchObject({ type: "boolean", default: false });
    }
    expect(inputs.commands).toMatchObject({ type: "string", default: "" });
    expect(inputs.commands?.required).not.toBe(true);
  });

  it("opts into verify without changing the default gates", () => {
    expect(inputs["use-verify"]).toMatchObject({ type: "boolean", default: false });
    expect(job?.steps.find((step) => step.name === "Run gates")?.env?.HARNESS_USE_VERIFY).toBe(
      "${{ inputs.use-verify }}",
    );
  });

  it("keeps all prerequisites blocking and reports setup failures in advisory or verdict mode", () => {
    expect(inputs.advisory).toMatchObject({ type: "boolean", default: false });
    const steps = job?.steps ?? [];
    for (const step of steps) {
      expect(step["continue-on-error"]).toBeUndefined();
      if (step.name !== "Set up pnpm" && step.name !== "Report unavailable gates") {
        expect(step.if).toBeUndefined();
      }
    }
    const report = steps.at(-2);
    expect(report?.name).toBe("Report unavailable gates");
    expect(report?.if).toBe("failure() && (inputs.advisory || inputs.report-verdict)");
    for (const id of ["checkout", "pm", "pnpm", "node", "harness-source", "install", "bin"]) {
      expect(report?.env?.FAILED_STEP).toContain(`steps.${id}.outcome == 'failure'`);
    }
    expect(steps.at(-1)?.env?.HARNESS_ADVISORY).toBe("${{ inputs.advisory }}");
  });

  it("checks the harness source from the reusable workflow before installing caller dependencies", () => {
    const steps = job?.steps ?? [];
    const node = steps.findIndex((step) => step.name === "Set up Node");
    const check = steps[node + 1];
    expect(check?.name).toBe("Check harness source");
    expect(check?.if).toBeUndefined();
    expect(check?.env?.WORKFLOW_REPOSITORY).toContain("workflow_repository");
    expect(check?.env?.WORKFLOW_SHA).toContain("workflow_sha");
    expect(check?.run).toContain("check-harness-source.ts");
    expect(steps[node + 2]?.name).toBe("Install");
  });

  it("retries the checker downloads and explains missing workflow metadata before downloading", () => {
    const source = job?.steps.find((step) => step.name === "Check harness source")?.run ?? "";
    expect(source.match(/--retry 3 --retry-all-errors/g)).toHaveLength(2);
    const result = spawnSync("bash", ["-e", "-c", source], {
      env: { WORKFLOW_REPOSITORY: "", WORKFLOW_SHA: "", PATH: "/usr/bin:/bin" },
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/::error.*workflow repository and commit/);
  });

  it("checks the installed harness bin before running gates", () => {
    const steps = job?.steps ?? [];
    const install = steps.findIndex((step) => step.name === "Install");
    const bin = steps[install + 1];
    expect(steps[install]?.run).toContain("--config.prefer-symlinked-executables=true");
    expect(bin?.name).toBe("Check harness bin");
    expect(bin?.run).toContain("check-harness-bin.ts");
    expect(bin?.env?.HARNESS_BIN_PACKAGES).toContain("steps.harness-source.outputs.packages");
    expect(bin?.env?.HARNESS_BIN_REQUIRED).toContain("inputs.use-verify");
    expect(bin?.env?.HARNESS_BIN_REQUIRED).toContain("inputs.lint-scope");
    expect(steps.findIndex((step) => step.name === "Run gates")).toBeGreaterThan(install + 1);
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

describe("gates.yml checker downloads", () => {
  const steps = job?.steps ?? [];
  const source = steps.find((step) => step.name === "Check harness source");
  const bin = steps.find((step) => step.name === "Check harness bin");
  const commit = "d0da7a9e31faa92af764f3f7b73ea4dd1518e02f";
  const tag = "07a5dc011b67c0263c339f0e9576de9ab1138c64";
  const outerTag = "a".repeat(40);
  const stubs = `curl() {
    local output url
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --output) output="$2"; shift ;;
        https://*) url="$1" ;;
      esac
      shift
    done
    echo "$url" >> "$DOWNLOADS"
    case "$url" in
      "$GITHUB_API_URL/repos/$WORKFLOW_REPOSITORY/git/tags/${outerTag}")
        echo '{"object":{"type":"tag","sha":"${tag}"}}' > "$output"
        echo 200 ;;
      "$GITHUB_API_URL/repos/$WORKFLOW_REPOSITORY/git/tags/${tag}")
        echo '{"object":{"type":"commit","sha":"${commit}"}}' > "$output"
        echo 200 ;;
      "$GITHUB_API_URL/repos/$WORKFLOW_REPOSITORY/git/tags/${commit}")
        echo 404 ;;
      "https://raw.githubusercontent.com/$WORKFLOW_REPOSITORY/${commit}/scripts/"*|https://registry.npmjs.org/*)
        touch "$output" ;;
      *) echo "HTTP 404 for $url" >&2; return 22 ;;
    esac
  }
  node() {
    case "$*" in
      *check-harness-source.ts*) echo '["@opendesignai/harness"]' ;;
      *check-harness-bin.ts*|*createHash*) ;;
      *) command node "$@" ;;
    esac
  }
  tar() { :; }
  `;

  it.each([
    ["a nested annotated tag", outerTag],
    ["a commit", commit],
  ])("downloads both checkers by commit SHA when the workflow SHA is %s", (_kind, sha) => {
    const dir = mkdtempSync(path.join(tmpdir(), "od-harness-downloads-"));
    const env = {
      PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
      RUNNER_TEMP: dir,
      GITHUB_OUTPUT: path.join(dir, "output"),
      DOWNLOADS: path.join(dir, "downloads"),
      GITHUB_API_URL: "https://api.github.com",
      WORKFLOW_REPOSITORY: "nexu-io/od-harness",
      WORKFLOW_SHA: sha,
    };
    try {
      const sourceResult = spawnSync("bash", ["-eo", "pipefail", "-c", stubs + source?.run], {
        cwd: dir,
        env,
        encoding: "utf8",
      });
      expect(sourceResult.status, sourceResult.stderr).toBe(0);

      const output = readFileSync(env.GITHUB_OUTPUT, "utf8");
      const outputKey = /steps\.harness-source\.outputs\.([\w-]+)/.exec(
        bin?.env?.WORKFLOW_SHA ?? "",
      )?.[1];
      const binSha = outputKey
        ? output
            .split("\n")
            .find((line) => line.startsWith(`${outputKey}=`))
            ?.slice(outputKey.length + 1)
        : sha;
      const binResult = spawnSync("bash", ["-eo", "pipefail", "-c", stubs + bin?.run], {
        cwd: dir,
        env: { ...env, WORKFLOW_SHA: binSha },
        encoding: "utf8",
      });
      expect(binResult.status, binResult.stderr).toBe(0);
      const downloads = readFileSync(env.DOWNLOADS, "utf8").split("\n");
      expect(
        downloads.filter((url) => url.startsWith("https://raw.githubusercontent.com/")),
      ).toEqual(
        ["check-harness-source.ts", "check-harness-bin.ts"].map(
          (script) =>
            `https://raw.githubusercontent.com/${env.WORKFLOW_REPOSITORY}/${commit}/scripts/${script}`,
        ),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("gates.yml gate script", () => {
  const script = job?.steps.find((s) => s.name === "Run gates")?.run ?? "";
  const dir = mkdtempSync(path.join(tmpdir(), "od-harness-gates-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  it.each(["Install", "Check harness source", "Set up Node"])(
    "names the failed prerequisite %s",
    (step) => {
      const report = job?.steps.find((item) => item.name === "Report unavailable gates");
      const summary = path.join(dir, `setup-${step}`);
      const result = spawnSync("bash", ["-e", "-c", report?.run ?? ""], {
        env: { HARNESS_ADVISORY: "true", GITHUB_STEP_SUMMARY: summary, FAILED_STEP: step },
        encoding: "utf8",
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(`::error title=harness-gates::Unverified. ${step} failed`);
      const text = readFileSync(summary, "utf8");
      expect(text).toContain("### harness-gates (advisory) — Unverified");
      expect(text).toContain(`${step} failed`);
      expect(text).not.toContain("0 clean");
    },
  );

  // Stub package managers as exported bash functions (they win over PATH, so the real pnpm never
  // runs): log the command line, fail when it contains the word in $FAIL.
  const STUBS = `stub() {
  echo "$*" >> "$LOG"
  if [ -n "$OX_OUTPUT" ] && [[ " $* " == *" oxlint "* ]]; then printf '%s' "$OX_OUTPUT"; return 1; fi
  if [ -n "$REAL_CLI" ] && [[ "$3" = od-harness ]]; then node "$REAL_CLI" "\${@:4}"; return; fi
  if [ -n "$VERIFY_LOG" ] && [[ " $* " == *" verify "* ]]; then echo "$VERIFY_LOG"; fi
  if [ -n "$GATE_EXIT" ] && [[ " $* " == *" --format json "* ]]; then echo "$GATE_JSON"; return "$GATE_EXIT"; fi
  case " $* " in *" oxlint "*)
    if [ -n "$REAL_OXLINT" ]; then "$REAL_OXLINT" "\${@:4}"; return; fi
    if [ "$MISSING_OXLINT" = true ]; then echo 'Command "oxlint" not found' >&2; return 1; fi
    echo "::error file=index.ts,line=2::Lint failure";;
  esac
  case " $* " in *" $FAIL "*) echo "::error::Diagnostic" >&2; return "\${FAIL_STATUS:-3}";; esac
  if [ "\${*: -1}" = --version ]; then printf '%s\\n' "$HARNESS_VERSION"; fi
}
pnpm() { stub pnpm "$@"; }
npx() { stub npx "$@"; }
export -f stub pnpm npx
grep() {
  if [ "$REQUIRE_C_LOCALE" = true ] && [ "$LC_ALL" != C ]; then return 2; fi
  command grep "$@"
}
`;

  function runGates(
    env: Record<string, string>,
    cwd = root,
  ): {
    status: number;
    log: string[];
    summary: string;
    output: string;
    outputs: string;
  } {
    const id = String(Math.random()).slice(2);
    const log = path.join(dir, `log-${id}`);
    const summary = path.join(dir, `summary-${id}`);
    const outputs = path.join(dir, `outputs-${id}`);
    writeFileSync(outputs, "");
    writeFileSync(log, "");
    writeFileSync(summary, "");
    const result = spawnSync("bash", ["-e", "-c", `${STUBS}${script}`], {
      cwd,
      encoding: "utf8",
      env: {
        PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
        TMPDIR: dir,
        LOG: log,
        GITHUB_OUTPUT: outputs,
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
        HARNESS_VERSION: "0.3.0-alpha.0",
        ...env,
      },
    });
    return {
      status: result.status ?? 1,
      log: readFileSync(log, "utf8").trim().split("\n").filter(Boolean),
      summary: readFileSync(summary, "utf8"),
      outputs: readFileSync(outputs, "utf8"),
      output: result.stdout + result.stderr,
    };
  }

  const sizeOnly = {
    HARNESS_LINT_SCOPE: "false",
    HARNESS_LINT: "false",
    HARNESS_RATCHET: "false",
    HARNESS_CLONES: "false",
    HARNESS_UNUSED: "false",
    HARNESS_ADVISORY: "true",
  };
  const strict = { ...sizeOnly, HARNESS_STRICT_RESULTS: "true" };
  const report = { HARNESS_REPORT_VERDICT: "true" };
  const finding = {
    kind: "size-limit",
    file: "a,b:c%20.ts",
    line: 801,
    message: "large\n::error::injected",
    fix: "split",
  };
  const failure = JSON.stringify({ ok: false, diagnostics: [finding] });
  const success = JSON.stringify({ ok: true, diagnostics: [] });

  it("requires startup and a completed report only for strict standalone harness gates", () => {
    expect(inputs["strict-results"]).toMatchObject({ type: "boolean", default: false });
    expect(job?.steps.at(-1)?.env?.HARNESS_STRICT_RESULTS).toBe("${{ inputs.strict-results }}");
    const broken = { FAIL: "--version", FAIL_STATUS: "1" };
    const result = runGates({ ...strict, ...broken });
    expect(result.status).toBe(2);
    expect(result.log).toEqual(["pnpm exec od-harness --version"]);
    expect(result.summary).toContain("Unverified");
    expect(runGates({ ...strict, HARNESS_VERSION: "garbage" }).status).toBe(2);
    expect(
      runGates({ ...strict, ...broken, HARNESS_SIZE: "false", HARNESS_COMMANDS: "exit 1" }).status,
    ).toBe(0);
    expect(runGates({ ...sizeOnly, FAIL: "size", FAIL_STATUS: "1" }).status).toBe(0);
    expect(runGates({ ...strict, HARNESS_USE_VERIFY: "true" }).status).toBe(0);
  });

  it.each(["pnpm", "npm"])(
    "rejects a %s startup crash even after a successful version probe",
    (manager) => {
      const result = runGates({
        ...strict,
        MANAGER: manager,
        FAIL: "size",
        FAIL_STATUS: "1",
        HARNESS_COMMANDS: "pnpm test",
      });
      expect(result.status).toBe(2);
      expect(result.output).toContain("::error::Diagnostic");
      expect(result.summary).toContain("Unverified");
      expect(result.log.at(-1)).toBe("pnpm test");
      expect(result.log.filter((c) => c.includes("size"))).toHaveLength(1);
    },
  );

  it("preserves the strict ratchet error for a missing base without parsing empty stdout", () => {
    const result = runGates({
      ...strict,
      ...report,
      HARNESS_SIZE: "false",
      HARNESS_RATCHET: "true",
      HARNESS_BASE_REF: "missing-base-l20",
      REAL_CLI: path.join(root, "src/cli/index.ts"),
    });
    expect(result.status, result.output).toBe(2);
    expect(result.outputs).toContain("verdict=unverified\nraw-exit=2");
    expect(result.output).toContain('cannot resolve base ref "missing-base-l20"');
    expect(result.output).not.toMatch(/SyntaxError|No consistent JSON|Check the pinned CLI/);
  });

  it.each([
    ["1", "not json"],
    ["1", "null"],
    ["1", '{"ok":false,"diagnostics":[null]}'],
    ["1", success],
    ["1", '{"ok":false,"diagnostics":[]}'],
    ["1", '{"ok":false,"diagnostics":[{}]}'],
    ["1", JSON.stringify({ ok: false, diagnostics: [{ ...finding, severity: "notice" }] })],
    ["0", '{"ok":true,"diagnostics":[],"notes":"oops"}'],
    ["0", failure],
    ["0", ""],
    ["0", JSON.stringify({ ok: true, diagnostics: [finding] })],
    ["2", failure],
  ])("rejects contradictory or missing gate evidence on exit %s (%s)", (code, json) => {
    const result = runGates({ ...strict, GATE_JSON: json, GATE_EXIT: code });
    expect(result.status, result.output).toBe(2);
    expect(result.output).not.toMatch(/SyntaxError|TypeError/);
    if (code === "2") expect(result.output).not.toContain("No consistent JSON gate result");
    else expect(result.output).toContain("No consistent JSON gate result");
  });

  it("accepts consistent JSON, escapes annotations and preserves shadow notices", () => {
    const result = runGates({ ...strict, GATE_JSON: failure, GATE_EXIT: "1" });
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain(
      "::warning file=a%2Cb%3Ac%2520.ts,line=801::large%0A::error::injected",
    );
    expect(result.output).toContain("Fix: split");
    expect(result.summary).toContain("Findings");
    expect(runGates({ ...strict, GATE_JSON: success, GATE_EXIT: "0" }).status).toBe(0);
    const shadow = runGates({
      ...strict,
      ...report,
      HARNESS_OPENAPI_COMPAT: "true",
      HARNESS_SIZE: "false",
      GATE_JSON: JSON.stringify({ ok: true, diagnostics: [{ ...finding, severity: "notice" }] }),
      GATE_EXIT: "0",
    });
    expect(shadow.status).toBe(0);
    expect(shadow.output).toContain("::notice file=");
    expect(shadow.summary).toContain("Clean");
    expect(shadow.summary).toContain("Notices");
    expect(shadow.outputs).toContain("has-notices=true");
  });

  it("exposes opt-in step, job and reusable workflow outputs, including setup failures", () => {
    expect(inputs["report-verdict"]).toMatchObject({ type: "boolean", default: false });
    expect(runGates({}).outputs).toBe("");
    const setup = job?.steps.at(-2);
    expect(job?.steps.at(-1)?.id).toBe("gates");
    expect(setup?.id).toBe("unavailable");
    for (const key of ["verdict", "raw-exit", "has-notices"]) {
      expect(job?.outputs[key]).toContain(
        `steps.gates.outputs.${key} || steps.unavailable.outputs.${key}`,
      );
      expect(gates.on.workflow_call.outputs[key]?.value).toContain(
        `jobs.harness-gates.outputs.${key}`,
      );
    }
    const summary = path.join(dir, "failed-setup");
    const output = path.join(dir, "setup-outputs");
    const result = spawnSync("bash", ["-e", "-c", setup?.run ?? ""], {
      env: {
        ...report,
        GITHUB_STEP_SUMMARY: summary,
        GITHUB_OUTPUT: output,
        FAILED_STEP: "Install",
      },
    });
    expect(result.status).toBe(0);
    expect(readFileSync(summary, "utf8")).toContain("### harness-gates — Unverified");
    expect(readFileSync(output, "utf8")).toContain("verdict=unverified\nraw-exit=2");
    const early = runGates({ ...report, HARNESS_USE_VERIFY: "true", HARNESS_VERSION: "bad" });
    expect(early.status).toBe(2);
    expect(early.outputs).toContain("verdict=unverified");
  });

  it.each(["true", "false"])(
    "reports three states for advisory=%s without hiding execution errors",
    (advisory) => {
      const env = {
        ...report,
        HARNESS_ADVISORY: advisory,
        HARNESS_USE_VERIFY: "true",
        FAIL: "verify",
      };
      for (const [code, verdict] of ["Clean", "Findings", "Unverified"].entries()) {
        const run = runGates({ ...env, FAIL_STATUS: String(code), HARNESS_TIMINGS: "true" });
        expect(run.status).toBe(code === 1 && advisory === "true" ? 0 : code);
        expect(run.outputs).toContain(`verdict=${verdict.toLowerCase()}\nraw-exit=${code}`);
        expect(run.summary).toContain(`— ${verdict}`);
        expect(run.summary).toContain(`Execution completed: ${code === 2 ? "no" : "yes"}`);
        expect(run.output).toContain(
          code === 1 && advisory === "true" ? "::warning::Diagnostic" : "::error::Diagnostic",
        );
      }
      const mixed = runGates({
        ...env,
        FAIL_STATUS: "1",
        HARNESS_COMMANDS: "echo private && exit 127",
        HARNESS_KNOWN_ISSUES: "true",
        HARNESS_MASKING: "true",
      });
      expect(mixed.status).toBe(2);
      expect(mixed.outputs).toContain("verdict=unverified");
      expect(mixed.summary).not.toContain("private");
      expect(mixed.summary).toContain("Known issues: unavailable");
      expect(mixed.summary).toContain("Masking: unavailable");
    },
  );

  const stale = "::error title=oxlint::There are suppressions that do not occur anymore.";
  it.each([
    ["\r\n", 0],
    ["\n", 0],
    ["!\r\n", 2],
    ["\r\r\n", 2],
  ])("only strips one terminal CR in %j", (ending, status) => {
    const run = runGates({
      ...sizeOnly,
      HARNESS_LINT: "true",
      HARNESS_SIZE: "false",
      OX_OUTPUT: stale + ending,
    });
    expect(run.status).toBe(status);
    expect(run.output).toContain("anymore." + ending);
  });

  it.each([
    "::warning title=oxlint::Warning: 1 unused suppression. Baseline slack remains.",
    "::notice::Shadow diagnostic",
  ])("detects %s with a grep that requires the C locale", (line) => {
    const run = runGates({
      ...report,
      HARNESS_USE_VERIFY: "true",
      REQUIRE_C_LOCALE: "true",
      VERIFY_LOG: line,
    });
    expect(run.outputs).toContain("has-notices=true");
  });

  it("reports a real verify slack warning as maintenance without changing the verdict", () => {
    const repo = createRepo();
    try {
      repo.write(".oxlintrc.json", '{"rules":{"no-debugger":"error"}}');
      repo.write("legacy.ts", "debugger;\ndebugger;\n");
      repo.write("oxlint-suppressions.json", '{"legacy.ts":{"no-debugger":{"count":2}}}');
      const env = {
        ...report,
        HARNESS_BASE_REF: repo.commit(),
        HARNESS_USE_VERIFY: "true",
        GITHUB_ACTIONS: "true",
      };
      repo.write("legacy.ts", "debugger;\n");
      repo.commit("fix one violation without pruning");
      const run = runGates({ ...env, REAL_CLI: path.join(root, "src/cli/index.ts") }, repo.dir);
      expect(run.status, run.output).toBe(0);
      expect(run.output).toContain("::warning title=oxlint::Warning: 1 unused suppression.");
      expect(run.outputs).toContain("verdict=clean");
      expect(run.outputs).toContain("has-notices=true");
      expect(run.summary).toContain("baseline refresh");
      repo.write("new.ts", "debugger;\n");
      const mixed = runGates({ ...env, REAL_CLI: path.join(root, "src/cli/index.ts") }, repo.dir);
      expect(mixed.status, mixed.output).toBe(1);
      expect(mixed.output).toContain("::error file=new.ts");
      expect(mixed.outputs).toContain("verdict=findings");
      expect(mixed.outputs).toContain("has-notices=true");
      expect(mixed.summary).toContain("baseline refresh");
      const unrelated = runGates({ ...env, VERIFY_LOG: "::warning title=oxlint::Warning: other." });
      expect(unrelated.outputs).toContain("has-notices=false");
      expect(unrelated.summary).not.toContain("baseline refresh");
    } finally {
      repo.cleanup();
    }
  });

  it.each(["true", "false"])("separates maintenance from findings with advisory=%s", (advisory) => {
    const env = {
      ...sizeOnly,
      ...report,
      HARNESS_ADVISORY: advisory,
      HARNESS_LINT: "true",
      HARNESS_SIZE: "false",
    };
    const only = runGates({ ...env, OX_OUTPUT: stale + "\r\n" });
    expect(only.status).toBe(0);
    expect(only.outputs).toContain("verdict=clean");
    expect(only.outputs).toContain("has-notices=true");
    expect(only.summary).toContain("baseline refresh");
    expect(only.output).toContain("::notice title=oxlint::");
    const mixed = runGates({ ...env, OX_OUTPUT: stale + "\n::error file=b.ts,line=1::real\n" });
    expect(mixed.status).toBe(advisory === "true" ? 0 : 1);
    expect(mixed.outputs).toContain("verdict=findings");
    expect(mixed.output).toContain("::notice title=oxlint::");
    expect(mixed.output).toContain("file=b.ts,line=1::real");
    expect(runGates({ ...env, OX_OUTPUT: stale + "\n::error::crash\n" }).status).toBe(2);
    const verify = runGates({
      ...env,
      HARNESS_USE_VERIFY: "true",
      VERIFY_LOG:
        "::notice title=oxlint::Unused suppressions. Run `od-harness baseline refresh` in a clean working tree and review the diff.",
    });
    expect(verify.outputs).toContain("verdict=clean");
    expect(verify.summary).toContain("baseline refresh");
  });
  it.each(["false", "true"])(
    "preserves blocking output and advises on findings with use-verify=%s",
    (mode) => {
      const env = {
        HARNESS_USE_VERIFY: mode,
        HARNESS_COMMANDS: "pnpm test",
        FAIL: mode === "true" ? "verify" : "oxlint",
        FAIL_STATUS: "1",
      };
      const cwd = path.join(root, "test");
      const blocking = runGates(env, cwd);
      expect(runGates({ ...env, HARNESS_ADVISORY: "false" }, cwd)).toEqual(blocking);
      expect(blocking.status).toBe(1);
      expect(blocking.output).toContain("::error::Diagnostic");
      expect(blocking.summary).toContain("Failed commands:");
      const advice = runGates({ ...env, HARNESS_ADVISORY: "true" }, cwd);
      expect(advice.status).toBe(0);
      expect(advice.log).toEqual(blocking.log);
      expect(advice.log.at(-1)).toBe("pnpm test");
      expect(advice.output).not.toContain("::error");
      expect(advice.output).toContain("::warning::Diagnostic");
      if (mode === "false")
        expect(advice.output).toContain("::warning file=test/index.ts,line=2::");
      expect(advice.summary).toContain("advisory) — Findings");
      expect(advice.summary).toContain("0 clean, 1 findings, 2 unavailable");
      expect(advice.summary).toContain("exit 1");
    },
  );

  it.each(["npm", "pnpm"])("fails missing Oxlint even when %s exits 1", (manager) => {
    const env = { MANAGER: manager, MISSING_OXLINT: "true" };
    expect(runGates(env).status).toBe(1);
    const advice = runGates({ ...env, HARNESS_ADVISORY: "true" });
    expect(advice.status).toBe(2);
    expect(advice.output).toContain("Oxlint exited 1 without file diagnostics");
    expect(advice.output).toContain("::error title=harness-gates::Unverified");
    expect(advice.summary).toContain("advisory) — Unverified");
    expect(advice.log.filter((cmd) => cmd.includes("oxlint"))).toHaveLength(1);
    expect(advice.log.at(-1)).toContain("unused");
  });

  it("recognizes Oxlint's fileless stale suppression finding in advisory mode", () => {
    const cwd = mkdtempSync(path.join(dir, "stale-"));
    expect(spawnSync("git", ["init", "-q"], { cwd }).status).toBe(0);
    writeFileSync(path.join(cwd, ".oxlintrc.json"), '{"rules":{"no-debugger":"error"}}');
    writeFileSync(path.join(cwd, "file.js"), "export const x = 1;\n");
    writeFileSync(
      path.join(cwd, "oxlint-suppressions.json"),
      '{"file.js":{"no-debugger":{"count":1}}}',
    );
    const env = {
      HARNESS_USE_VERIFY: "false",
      REAL_OXLINT: path.join(root, "node_modules/.bin/oxlint"),
    };
    expect(runGates(env, cwd).status).toBe(1);
    const advice = runGates({ ...env, HARNESS_ADVISORY: "true" }, cwd);
    expect(advice.status, advice.output).toBe(0);
    expect(advice.output).toContain(
      "::warning title=oxlint::There are suppressions that do not occur anymore.",
    );
    expect(advice.summary).toContain("advisory) — Findings");
    expect(advice.output).not.toContain("Unverified");
  });

  it("distinguishes a broken config from actual Oxlint findings", () => {
    const cwd = mkdtempSync(path.join(dir, "oxlint-"));
    expect(spawnSync("git", ["init", "-q"], { cwd }).status).toBe(0);
    const config = path.join(cwd, ".oxlintrc.json");
    writeFileSync(path.join(cwd, "file.js"), "debugger;\n");
    const env = {
      HARNESS_ADVISORY: "true",
      REAL_OXLINT: path.join(root, "node_modules/.bin/oxlint"),
    };
    writeFileSync(config, "{ invalid json");
    const broken = runGates(env, cwd);
    expect(broken.status).toBe(2);
    expect(broken.summary).toContain("advisory) — Unverified");
    writeFileSync(config, JSON.stringify({ jsPlugins: ["./missing-plugin.mjs"] }));
    const missingPlugin = runGates(env, cwd);
    expect(missingPlugin.status).toBe(2);
    expect(missingPlugin.summary).toContain("advisory) — Unverified");
    writeFileSync(config, JSON.stringify({ rules: { "no-debugger": "error" } }));
    const lint = runGates(env, cwd);
    expect(lint.status).toBe(0);
    expect(lint.output).toContain("::warning file=file.js,line=1");
    expect(lint.summary).toContain("advisory) — Findings");
  });

  it.each([
    ["2", "1"],
    ["127", "1"],
    ["1", "2"],
  ])("prioritizes unverified results for exits %s then %s", (first, second) => {
    const result = runGates({
      HARNESS_ADVISORY: "true",
      HARNESS_USE_VERIFY: "true",
      FAIL: "verify",
      FAIL_STATUS: first,
      HARNESS_COMMANDS: `exit ${second}`,
      HARNESS_TIMINGS: "true",
    });
    expect(result.status).toBe(2);
    expect(result.output).toContain("::error title=harness-gates::Unverified");
    expect(result.summary).toMatch(/^### harness-gates \(advisory\) — Unverified/);
    expect(result.summary).toContain("— exit " + first);
    expect(result.summary).toContain("— exit " + second);
    expect(result.summary).toContain('"success":false');
    expect(result.summary).not.toContain("All commands passed");
  });

  it("reports an unsupported verify version as unverified and a clean run as clean", () => {
    const env = { HARNESS_ADVISORY: "true", HARNESS_USE_VERIFY: "true" };
    const result = runGates({ ...env, HARNESS_VERSION: "0.2.0" });
    expect(result.status).toBe(2);
    expect(result.output).toContain("::error title=harness-gates::Unverified");
    expect(result.summary).toContain("use-verify requires");
    const clean = runGates(env);
    expect(clean.status).toBe(0);
    expect(clean.summary).toContain("advisory) — Clean");
  });

  it("keeps known issues offline and opt-in", () => {
    expect(inputs["known-issues"]).toMatchObject({ type: "boolean", default: false });
    const cwd = mkdtempSync(path.join(dir, "history-"));
    const bin = path.join(cwd, "node_modules/.bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      path.join(bin, "od-harness"),
      '#!/bin/bash\n[ "$*" = "history --known-only" ] || exit 2\necho known-issues\n',
      { mode: 0o755 },
    );
    const env = { HARNESS_LINT: "false" };
    expect(runGates(env, cwd).summary).not.toContain("known-issues");
    const enabled = runGates({ ...env, HARNESS_KNOWN_ISSUES: "true", FAIL: "ratchet" }, cwd);
    expect(enabled.status).toBe(1);
    expect(enabled.summary).toContain("known-issues");
  });

  it("only includes the masking advisory on request and preserves the gate status", () => {
    expect(inputs.masking).toMatchObject({ type: "boolean", default: false });
    const cwd = mkdtempSync(path.join(dir, "masking-"));
    const bin = path.join(cwd, "node_modules/.bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      path.join(bin, "od-harness"),
      '#!/bin/bash\n[ "$*" = "masking --base abc123" ] || exit 2\necho advisory\necho private >&2\nexit "${ADVISORY_STATUS:-0}"\n',
      { mode: 0o755 },
    );
    const env = { HARNESS_LINT: "false", HARNESS_MASKING: "true" };
    expect(runGates({ HARNESS_LINT: "false" }, cwd).summary).not.toContain("advisory");
    const enabled = runGates(env, cwd);
    expect(enabled.summary).toContain("~~~text\nadvisory\n~~~");
    const maskingLine = enabled.output
      .split("\n")
      .find((line) => line.startsWith("OD_HARNESS_MASKING "));
    expect(maskingLine).toBeDefined();
    expect(JSON.parse(maskingLine!.slice("OD_HARNESS_MASKING ".length))).toMatchObject({
      label: "Masking",
      state: "reported",
      text: "advisory",
    });
    expect(enabled.summary).not.toContain("private");
    expect(enabled.status).toBe(0);
    const unavailable = runGates({ ...env, ADVISORY_STATUS: "2" }, cwd);
    expect(unavailable.status).toBe(0);
    expect(unavailable.summary).not.toContain("advisory");
    expect(runGates({ ...env, FAIL: "ratchet" }, cwd).status).toBe(1);
  });

  it("keeps timings opt-in, never reruns commands and preserves failures", () => {
    expect(inputs.timings).toMatchObject({ type: "boolean", default: false });
    const disabled = runGates({});
    expect(disabled.summary).not.toContain("Command timings");
    const enabled = runGates({
      HARNESS_TIMINGS: "true",
      HARNESS_RUNNER: "ubuntu-latest",
      GITHUB_EVENT_NAME: "push",
    });
    expect(enabled.status).toBe(0);
    expect(enabled.log).toEqual(disabled.log);
    expect(enabled.summary).toContain("ci/gates/1-gate");
    expect(enabled.summary).toContain('"success":true');
    const timingLine = enabled.output
      .split("\n")
      .find((line) => line.startsWith("OD_HARNESS_TIMINGS "));
    expect(timingLine).toBeDefined();
    expect(JSON.parse(timingLine!.slice("OD_HARNESS_TIMINGS ".length))).toMatchObject({
      success: true,
    });
    const failed = runGates({ HARNESS_TIMINGS: "true", FAIL: "ratchet" });
    expect(failed.status).toBe(1);
    expect(failed.log).toEqual(disabled.log);
    expect(failed.summary).toContain('"success":false');
  });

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

  describe("opt-in comparison base", () => {
    const resolve = job?.steps.find((step) => step.name === "Resolve base ref");
    const workflowSha = "d".repeat(40);
    function resolveBase(cwd: string, env: Record<string, string>) {
      const file = path.join(dir, "resolved-" + String(Math.random()).slice(2));
      writeFileSync(file, "");
      const result = spawnSync(
        "bash",
        [
          "-eo",
          "pipefail",
          "-c",
          `
        curl() {
          local output
          if [ "$CURL_404" = true ]; then
            echo "curl: (22) The requested URL returned error: 404" >&2
            return 22
          fi
          [[ " $* " == *" --max-time 30 "* ]] || return 28
          while [ "$#" -gt 1 ]; do
            if [ "$1" = --output ]; then output=$2; shift; fi
            shift
          done
          [[ "$1" == "https://raw.githubusercontent.com/nexu-io/od-harness/${workflowSha}/src/cli/"* ]] || return 22
          cp "$SOURCE/\${1##*/}" "$output"
        }
        ${resolve?.run}`,
        ],
        {
          cwd,
          encoding: "utf8",
          env: {
            PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
            TMPDIR: dir,
            RUNNER_TEMP: dir,
            GITHUB_ENV: file,
            SOURCE: path.join(root, "src/cli"),
            WORKFLOW_REPOSITORY: "nexu-io/od-harness",
            WORKFLOW_SHA: workflowSha,
            GITHUB_ACTIONS: "true",
            HARNESS_RESOLVE_BASE: "true",
            ...env,
          },
        },
      );
      return {
        status: result.status,
        output: result.stdout + result.stderr,
        values: Object.fromEntries(
          readFileSync(file, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => line.split("=")),
        ) as Record<string, string>,
      };
    }
    it("annotates a resolver download failure without exporting a partial base", () => {
      const result = resolveBase(root, { PR_BASE: workflowSha, CURL_404: "true" });
      expect(result.status).toBe(2);
      expect(result.output).toContain("curl: (22) The requested URL returned error: 404");
      expect(result.output).toMatch(/::error title=harness-gates::.*git\.ts/);
      expect(result.values).toEqual({});
    });

    it("preserves event defaults and pins the resolver to the reusable workflow", () => {
      expect(inputs["resolve-comparison-base"]).toMatchObject({ type: "boolean", default: false });
      expect(resolve?.env?.HARNESS_RESOLVE_BASE).toBe("${{ inputs.resolve-comparison-base }}");
      expect(resolve?.env?.WORKFLOW_SHA).toBe("${{ steps.harness-source.outputs.workflow-sha }}");
      expect(resolve?.env?.WORKFLOW_REPOSITORY).toContain("workflow_repository");
      for (const env of [
        { PR_BASE: workflowSha },
        { MERGE_GROUP_BASE: workflowSha },
        { PUSH_BEFORE: workflowSha },
        {},
      ]) {
        const raw = resolveBase(root, { ...env, HARNESS_RESOLVE_BASE: "false" });
        expect(raw.status).toBe(0);
        expect(raw.values).toEqual({
          HARNESS_BASE_REF: Object.keys(env).length ? workflowSha : "HEAD",
        });
      }
    });

    function checkGates(
      cwd: string,
      env: Record<string, string>,
      event: string,
      effective: string,
    ) {
      const resolved = resolveBase(cwd, env);
      expect(resolved.status, resolved.output).toBe(0);
      expect(resolved.values).toMatchObject({
        HARNESS_BASE_REF: event,
        HARNESS_EVENT_BASE_REF: event,
        HARNESS_COMPARISON_BASE: effective,
      });
      for (const mode of ["false", "true"]) {
        const run = runGates(
          {
            ...resolved.values,
            HARNESS_RESOLVE_BASE: "true",
            HARNESS_USE_VERIFY: mode,
            HARNESS_OPENAPI_COMPAT: "true",
            HARNESS_COMMANDS:
              'echo "extra $HARNESS_BASE_REF $HARNESS_EVENT_BASE_REF $HARNESS_COMPARISON_BASE"',
          },
          cwd,
        );
        expect(run.status, run.output).toBe(0);
        expect(run.output).toContain(`extra ${event} ${event} ${effective}`);
        if (mode === "false") {
          for (const gate of ["clones", "unused", "openapi-compat"]) {
            expect(run.log).toContain(`pnpm exec od-harness ${gate} --base ${effective}`);
          }
          expect(run.log).toContain(`pnpm exec od-harness ratchet --base ${event}`);
        } else {
          expect(run.log).toContain(`pnpm exec od-harness verify --ci --base ${event}`);
        }
      }
    }

    it("ignores target-only regressions on a rebuilt test merge and checks event identity", () => {
      const repo = createRepo();
      try {
        repo.write("app/package.json", "{}");
        const base = repo.commit("event");
        repo.git("switch", "-qc", "topic");
        repo.write("topic.md", "topic");
        const topic = repo.commit();
        repo.git("switch", "-q", "main");
        repo.write("app/unused.ts", "export const unused = 1;");
        const target = repo.commit("target advances");
        repo.git("merge", "--no-edit", "topic");
        const head = repo.git("rev-parse", "HEAD");
        const event = path.join(dir, "pull-request.json");
        const env = {
          PR_BASE: base,
          GITHUB_SHA: head,
          GITHUB_EVENT_NAME: "pull_request",
          GITHUB_REF: "refs/pull/5/merge",
          GITHUB_EVENT_PATH: event,
        };
        writeFileSync(
          event,
          JSON.stringify({ pull_request: { base: { sha: base }, head: { sha: topic } } }),
        );
        const cwd = path.join(repo.dir, "app");
        expect(
          resolveBase(cwd, { ...env, GITHUB_EVENT_PATH: path.join(dir, "missing-event") }).status,
        ).toBe(2);
        checkGates(cwd, env, base, target);
        checkGates(cwd, { ...env, GITHUB_REF: "refs/heads/topic" }, base, base);
        writeFileSync(
          event,
          JSON.stringify({ pull_request: { base: { sha: base }, head: { sha: target } } }),
        );
        checkGates(cwd, env, base, base);
      } finally {
        repo.cleanup();
      }
    });

    it("finds independent regressions on divergent branches and handles push and merge queue bases", () => {
      const repo = createRepo();
      try {
        const base = repo.commit();
        repo.write("unused.ts", "export const unused = 1;");
        const target = repo.commit("target");
        repo.git("switch", "-qc", "topic", base);
        repo.write("unused.ts", "export const unused = 1;");
        const head = repo.commit("same regression");
        checkGates(repo.dir, { PR_BASE: target, GITHUB_EVENT_NAME: "pull_request" }, target, base);
        checkGates(
          repo.dir,
          { MERGE_GROUP_BASE: base, GITHUB_EVENT_NAME: "merge_group" },
          base,
          base,
        );
        const event = path.join(dir, "push.json");
        writeFileSync(
          event,
          JSON.stringify({ before: base, after: head, ref: "refs/heads/topic" }),
        );
        checkGates(
          repo.dir,
          {
            PUSH_BEFORE: base,
            GITHUB_EVENT_NAME: "push",
            GITHUB_SHA: head,
            GITHUB_REF: "refs/heads/topic",
            GITHUB_EVENT_PATH: event,
          },
          base,
          base,
        );
        for (const value of ["", "0".repeat(40), workflowSha, head, "HEAD"]) {
          expect(resolveBase(repo.dir, { PR_BASE: value }).status, value).toBe(2);
        }
        repo.write(".git/shallow", head + "\n");
        expect(resolveBase(repo.dir, { PR_BASE: base }).status).toBe(2);
        repo.remove(".git/shallow");
        repo.git("switch", "--orphan", "unrelated");
        repo.commit();
        expect(resolveBase(repo.dir, { PR_BASE: base }).status).toBe(2);
      } finally {
        repo.cleanup();
      }
    });
  });
  it("runs openapi-compat only when opted in", () => {
    const enabled = runGates({
      HARNESS_LINT_SCOPE: "false",
      HARNESS_LINT: "false",
      HARNESS_SIZE: "false",
      HARNESS_RATCHET: "false",
      HARNESS_CLONES: "false",
      HARNESS_UNUSED: "false",
      HARNESS_OPENAPI_COMPAT: "true",
    });
    expect(enabled.status).toBe(0);
    expect(enabled.log).toEqual(["pnpm exec od-harness openapi-compat --base abc123"]);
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

  it("runs the legacy defaults without probing the harness version", () => {
    const result = runGates({
      HARNESS_USE_VERIFY: "false",
      HARNESS_CLONES: "false",
      HARNESS_UNUSED: "false",
      FAIL: "--version",
      HARNESS_COMMANDS: "pnpm test",
    });
    expect(result.status).toBe(0);
    expect(result.log).toEqual([
      "pnpm exec od-harness lint-scope",
      "pnpm exec oxlint --deny-warnings --format github",
      "pnpm exec od-harness size",
      "pnpm exec od-harness ratchet --base abc123",
      "pnpm test",
    ]);
  });

  it.each(["pnpm", "npm"])("runs verify before commands through %s", (manager) => {
    const result = runGates({
      MANAGER: manager,
      HARNESS_USE_VERIFY: "true",
      HARNESS_LINT_SCOPE: "false",
      HARNESS_LINT: "false",
      HARNESS_SIZE: "false",
      HARNESS_RATCHET: "false",
      HARNESS_BASE_REF: "a base ref",
      HARNESS_COMMANDS: "pnpm test",
    });
    const exec = manager === "pnpm" ? "pnpm exec" : "npx --no-install";
    expect(result.status).toBe(0);
    expect(result.log).toEqual([
      `${exec} od-harness --version`,
      `${exec} od-harness verify --ci --base a base ref`,
      "pnpm test",
    ]);
    for (const gate of ["lint-scope", "lint", "size", "ratchet", "clones", "unused"]) {
      expect(result.output).toMatch(new RegExp(`^::warning[^\n]*The ${gate} input`, "m"));
    }
  });

  it("skips warnings for default legacy inputs and runs commands even if verify fails", () => {
    const result = runGates({
      HARNESS_USE_VERIFY: "true",
      HARNESS_CLONES: "false",
      HARNESS_UNUSED: "false",
      HARNESS_COMMANDS: "pnpm test",
      FAIL: "verify",
    });
    expect(result.status).not.toBe(0);
    expect(result.output).not.toContain("::warning");
    expect(result.log.at(-1)).toBe("pnpm test");
    expect(result.summary).toContain("verify --ci");
  });

  it.each(["0.1.0-alpha.0", "0.2.0", "0.3.0-alpha", "0.3.0-1", "garbage", ""])(
    "reports the minimum version when preflight sees %j",
    (version) => {
      const result = runGates({
        HARNESS_USE_VERIFY: "true",
        HARNESS_VERSION: version,
        HARNESS_COMMANDS: "pnpm test",
      });
      expect(result.status).not.toBe(0);
      expect(result.output).toMatch(/::error.*0\.3\.0-alpha\.0/);
      expect(result.log).toEqual(["pnpm exec od-harness --version"]);
    },
  );

  it("reports the minimum version if the harness cannot print its version", () => {
    const result = runGates({ HARNESS_USE_VERIFY: "true", FAIL: "--version" });
    expect(result.status).not.toBe(0);
    expect(result.output).toMatch(/::error.*0\.3\.0-alpha\.0/);
    expect(result.log).toEqual(["pnpm exec od-harness --version"]);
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
    const env = {
      HARNESS_LINT_SCOPE: "false",
      HARNESS_LINT: "false",
      HARNESS_SIZE: "false",
      HARNESS_RATCHET: "false",
      HARNESS_CLONES: "false",
      HARNESS_UNUSED: "false",
    };
    const result = runGates(env);
    expect(result.status).toBe(1);
    const advice = runGates({ ...env, HARNESS_ADVISORY: "true" });
    expect(advice.status).toBe(2);
    expect(advice.output).toContain("::error title=harness-gates::Unverified. Nothing to run");
    expect(advice.summary).toContain("advisory) — Unverified");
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
  it("runs only the required gate, on a GitHub-hosted runner", () => {
    const { jobs } = load("ci.yml") as { jobs: Record<string, unknown> };
    expect(Object.keys(jobs)).toEqual(["harness-gates"]);
    expect(jobs).toMatchObject({ "harness-gates": { with: { "runs-on": "ubuntu-24.04" } } });
  });

  it("allows only pull request events to cancel runs already in progress", () => {
    const ci = load("ci.yml") as { concurrency: Record<string, unknown> };
    expect(ci.concurrency.group).toBe(
      "ci-${{ github.event_name == 'pull_request' && github.ref || github.run_id }}",
    );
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
    expect(gate?.with["fetch-depth"]).toBe(0);
    expect(gate?.with.commands).toContain("bash scripts/check-ci-base.sh");
    expect(gate?.with.commands).toContain("pnpm check");
    expect(gate?.with.commands).toContain("node dist/cli.mjs lint-scope");
    for (const command of ["ratchet", "clones", "unused"]) {
      expect(gate?.with.commands).toContain(
        `node dist/cli.mjs ${command} --base "$HARNESS_BASE_REF"`,
      );
    }
  });
});

describe("path-filtered workflows", () => {
  interface Filtered {
    on: { pull_request: { paths: string[] } } & Record<string, unknown>;
    jobs: Record<string, { "runs-on": string; strategy?: unknown; steps: Step[] }>;
  }
  const windows = load("windows-hooks.yml") as unknown as Filtered;
  const consumer = load("consumer-versions.yml") as unknown as Filtered;
  const triggers = (workflow: Filtered, file: string): boolean =>
    workflow.on.pull_request.paths.some((pattern) => path.matchesGlob(file, pattern));

  it("runs on pull requests or by hand, never again on main", () => {
    for (const workflow of [windows, consumer]) {
      expect(Object.keys(workflow.on)).toEqual(["pull_request", "workflow_dispatch"]);
    }
  });

  it("runs the Windows hook tests for code, tests and dependencies, not for docs", () => {
    for (const file of [
      "src/hook/runtime/io.ts",
      "src/cli/doctor.ts",
      "skills/any/SKILL.md",
      "test/hook/paths.test.ts",
      "test/hook-wiring/runtime-fixture.ts",
      "test/cli/repo.ts",
      "scripts/lib/oxlint-diagnostics.ts",
      "pnpm-lock.yaml",
      ".gitattributes",
      ".github/workflows/windows-hooks.yml",
    ]) {
      expect(triggers(windows, file), file).toBe(true);
    }
    for (const file of ["README.md", "docs/hooks.md", ".github/workflows/ci.yml"]) {
      expect(triggers(windows, file), file).toBe(false);
    }
  });

  it("bounds concurrent Windows hook launches and budgets Git fixture setup separately", () => {
    const hooks = windows.jobs["windows-hooks"];
    expect(hooks?.["runs-on"]).toBe("windows-latest");
    const run = hooks?.steps.find((step) => step.run?.includes("vitest run"))?.run;
    expect(run?.split(/\s+/)).toEqual(
      expect.arrayContaining([
        "--maxWorkers=2",
        "--maxConcurrency=1",
        "--hookTimeout=30000",
        "test/hook",
        "test/cli/init.test.ts",
        "test/cli/doctor.test.ts",
      ]),
    );
  });

  it("checks every consumer combination in one job per system when the gate changes", () => {
    for (const file of [
      ".github/workflows/gates.yml",
      ".github/workflows/consumer-versions.yml",
      "scripts/smoke-consumer.sh",
      "package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      ".gitattributes",
    ]) {
      expect(triggers(consumer, file), file).toBe(true);
    }
    const versions = consumer.jobs["consumer-versions"];
    expect(versions?.strategy).toEqual({
      "fail-fast": false,
      matrix: { os: ["ubuntu-24.04", "windows-latest"] },
    });
    const script = versions?.steps.find((step) => step.run?.includes("smoke-consumer.sh"))?.run;
    for (const failing of ["", "npm 0.4.0-alpha.0"]) {
      // Stand in for the smoke script: list each combination and fail the selected one.
      const stub = `bash() { echo "ran $2 $3"; [ "$2 $3" != "${failing}" ]; }\n${script}`;
      const result = spawnSync("bash", ["-eo", "pipefail", "-c", stub], { encoding: "utf8" });
      expect(result.stdout.match(/^ran .+$/gm)).toEqual([
        "ran npm 0.4.0-alpha.0",
        "ran npm 0.7.0-alpha.2",
        "ran pnpm 0.4.0-alpha.0",
        "ran pnpm 0.7.0-alpha.2",
      ]);
      expect(result.status).toBe(failing === "" ? 0 : 1);
      expect(result.stdout.includes("::error")).toBe(failing !== "");
    }
  });
});
