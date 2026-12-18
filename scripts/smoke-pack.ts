// Pack the package, install the tarball into fresh npm and pnpm projects, type-check and generate
// the lint configuration, then check that Oxlint reports od rules and that the CLI works: size,
// ratchet, clones, unused, lint-scope and baseline move, and gates.yml with clones and unused on.
// Run: pnpm smoke [--keep]
// Needs network access (the consumers install oxlint and the harness dependencies).
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import backend from "oxlint-tsgolint/package.json" with { type: "json" };
import { parse } from "yaml";
import {
  type Diagnostic,
  PARSE_OR_CONFIG_ERROR,
  UNUSED_DIRECTIVE,
  ruleOf,
} from "./lib/oxlint-diagnostics.ts";

// Fixture commits belong to a separate repository from the job running this script.
delete process.env.GITHUB_EVENT_NAME;
const root = path.resolve(import.meta.dirname, "..");
const keep = process.argv.includes("--keep");
const pnpm = process.env.npm_execpath?.includes("pnpm") ? process.env.npm_execpath : "pnpm";
// The consumer pins the same Oxlint version this repository tests against.
const OXLINT_VERSION = (
  JSON.parse(readFileSync(path.join(root, "node_modules/oxlint/package.json"), "utf8")) as {
    version: string;
  }
).version;

function run(
  cmd: string,
  args: string[],
  cwd: string,
  env?: NodeJS.ProcessEnv,
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(cmd, args, { cwd, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { status: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
}

function must(cmd: string, args: string[], cwd: string): string {
  const result = run(cmd, args, cwd);
  if (result.status !== 0) {
    throw new Error(
      `${cmd} ${args.join(" ")} failed (${result.status}):\n${result.stderr}${result.stdout}`,
    );
  }
  return result.stdout;
}

// The "Run gates" step of gates.yml with every gate on and no extra commands. When this script
// runs under pnpm, `pnpm` is that pnpm (an exported function wins over PATH).
const GATE_SCRIPT =
  (
    parse(readFileSync(path.join(root, ".github/workflows/gates.yml"), "utf8")) as {
      jobs: { "harness-gates": { steps: { name?: string; run?: string }[] } };
    }
  ).jobs["harness-gates"].steps.find((step) => step.name === "Run gates")?.run ?? "exit 1";

function runGates(
  cwd: string,
  manager: "npm" | "pnpm",
  base = must("git", ["rev-parse", "HEAD^"], cwd).trim(),
  advisory = false,
): { status: number; ran: string[]; output: string } {
  const summary = path.join(cwd, "..", `gates-summary-${manager}.md`);
  const pnpmFunction = pnpm === "pnpm" ? "" : `pnpm() { "${pnpm}" "$@"; }\nexport -f pnpm\n`;
  const result = spawnSync("bash", ["-e", "-c", `${pnpmFunction}${GATE_SCRIPT}`], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GITHUB_ACTIONS: "true",
      MANAGER: manager,
      HARNESS_LINT_SCOPE: "true",
      HARNESS_LINT: "true",
      HARNESS_SIZE: "true",
      HARNESS_RATCHET: "true",
      HARNESS_ADVISORY: String(advisory),
      HARNESS_CLONES: "true",
      HARNESS_UNUSED: "true",
      HARNESS_COMMANDS: "",
      HARNESS_BASE_REF: base,
      GITHUB_STEP_SUMMARY: summary,
    },
  });
  const output = result.stdout + result.stderr;
  return {
    status: result.status ?? 1,
    ran: [...output.matchAll(/^::group::(.+)$/gm)].map((m) => m[1] ?? ""),
    output,
  };
}

const failures: string[] = [];
function check(label: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "ok  " : "FAIL"} ${label}${detail ? `: ${detail}` : ""}`);
  if (!ok) failures.push(label);
}

const work = realpathSync(mkdtempSync(path.join(tmpdir(), "od-harness-smoke-")));
must(pnpm, ["run", "build"], root);
must(pnpm, ["pack", "--pack-destination", work], root);
const tarball = path.join(work, readdirSync(work).find((f) => f.endsWith(".tgz")) ?? "");
console.log(`packed ${path.basename(tarball)}`);

// What the tarball ships: the license, no internal drafts, and a publishable package.json.
const packed = must("tar", ["-tzf", tarball], work).split("\n");
const skillReference = "skills/od-pre-pr-review/references/rule-intents.md";
check("the tarball contains LICENSE", packed.includes("package/LICENSE"));
check("the tarball ships the review skill reference", packed.includes(`package/${skillReference}`));
check(
  "the tarball contains the licenses of the bundled packages",
  packed.includes("package/dist/THIRD-PARTY-LICENSES.md"),
);
const declarations = packed.filter((file) => /\.d\.[cm]?ts$/.test(file)).toSorted();
check(
  "the tarball ships declarations for all public code entry points",
  JSON.stringify(declarations) ===
    JSON.stringify([
      "package/dist/config.d.mts",
      "package/dist/hook.d.mts",
      "package/dist/plugin.d.mts",
      "package/dist/report.d.mts",
    ]),
  declarations.join(", "),
);
check(
  "the tarball leaves out docs/upstream (issue drafts)",
  !packed.some((f) => f.startsWith("package/docs/upstream/")),
);
const manifest = JSON.parse(must("tar", ["-xzOf", tarball, "package/package.json"], work)) as {
  [key: string]: unknown;
  devDependencies: Record<string, string>;
  peerDependencies: Record<string, string>;
  peerDependenciesMeta: Record<string, { optional?: boolean }>;
};
check(
  "the tarball ships the type-aware preset with an exact optional tsgolint peer",
  packed.includes("package/presets/type-aware.json") &&
    manifest.peerDependencies["oxlint-tsgolint"] === backend.version &&
    manifest.peerDependenciesMeta["oxlint-tsgolint"]?.optional === true,
);
check(
  "package.json is publishable: Apache-2.0, not private, public access under the alpha tag",
  manifest.license === "Apache-2.0" &&
    !("private" in manifest) &&
    JSON.stringify(manifest.publishConfig) === JSON.stringify({ access: "public", tag: "alpha" }),
  JSON.stringify({
    license: manifest.license,
    private: manifest.private,
    publishConfig: manifest.publishConfig,
  }),
);

const SOURCE = `import { GameStudio } from "./game/GameStudio";
// eslint-disable-next-line od/no-raw-fetch
export const data = fetch("/motion-api/games");
export const value = localStorage.getItem("k");
export const title = (isZh: boolean) => (isZh ? "标题" : "Title");
export { GameStudio };
`;

// A rule-less directive on line 1 crashed eslint-comments under Oxlint before the wrapper.
const RULE_LESS_SOURCE = `/* eslint-disable */
export const hidden = localStorage.getItem("a");
/* eslint-enable */
export const shown = localStorage.getItem("b");
`;

const CJK_SOURCE = `export const title = "标题";
`;

const UNUSED_SOURCE = `// eslint-disable-next-line no-console
export const unused = 1;
`;

// These React Compiler rules report only with the opt-in react-compiler preset.
const COMPILER_SOURCE = `import { useRef } from "react";
export function Clock() {
  const ref = useRef(0);
  return <div>{ref.current}{Date.now()}</div>;
}
export function UnsupportedSyntax() {
  eval("0");
  return <div />;
}
`;
const COMPILER_CODES = ["react(refs)", "react(purity)", "react(unsupported-syntax)"];

// A function large enough for jscpd (12 lines, 80 tokens), reached from the knip entry main.ts.
const mathSource = (name: string): string => `export function ${name}(input: number[]): number {
  let total = 0;
  for (const value of input) {
    if (value > 10) {
      total += value * 2;
    } else if (value < 0) {
      total -= Math.abs(value) + 1;
    } else {
      total += value;
    }
  }
  const scaled = total * 3 + input.length;
  const shifted = scaled - Math.floor(scaled / 7);
  return shifted > 100 ? shifted - 100 : shifted;
}
`;
const MAIN_SOURCE = `import { score } from "./motion/math";
console.log(score([1, 2, 3]));
`;

const LINT_CONFIG = "lint-config.mts";

function writeLintConfig(app: string): void {
  const invalid = "lint-config.invalid.mts";
  writeFileSync(
    path.join(app, LINT_CONFIG),
    `import { presets, type OxlintConfig } from "@opendesignai/harness/config";

const config = {
  extends: [presets.base, presets["platform-boundary"]],
  rules: {
    "od/no-shell-imports-product": [
      "error",
      { shell: ["studio/src/"], product: ["studio/src/motion/game/"] },
    ],
  },
  overrides: [
    {
      files: ["**/*.generated.ts"],
      rules: {
        "od/no-raw-storage": ["warn", { wrapper: "studio/src/storage.ts" }],
        "no-console": ["warn", { allow: ["warn"] }],
      },
    },
  ],
} satisfies OxlintConfig;

console.log(JSON.stringify(config, null, 2));
`,
  );
  writeFileSync(
    path.join(app, invalid),
    `import { presets, type OxlintConfig } from "@opendesignai/harness/config";

export const config = {
  extends: [presets.bsae],
  rules: { "od/no-raw-storage": ["error", { wrapper: true }] },
  overrides: [
    { files: ["**/*.ts"], rules: { "od/no-locale-branch": ["warn", { trackAliases: "yes" }] } },
  ],
} satisfies OxlintConfig;
`,
  );
  const tsc = path.join(root, "node_modules/.bin/tsc");
  const args = ["--noEmit", "--strict", "--module", "NodeNext", "--pretty", "false"];
  const good = run(tsc, [...args, LINT_CONFIG], app);
  check("the packed config example type-checks", good.status === 0, good.stderr + good.stdout);
  const bad = run(tsc, [...args, invalid], app);
  check(
    "the packed types reject a mistyped preset and invalid rule options at both levels",
    bad.status !== 0 &&
      bad.stdout.includes("Property 'bsae' does not exist") &&
      bad.stdout.includes("Type 'boolean' is not assignable to type 'string'") &&
      bad.stdout.includes("Type 'string' is not assignable to type 'boolean | undefined'"),
    (bad.stdout + bad.stderr).trim(),
  );
  writeFileSync(path.join(app, ".oxlintrc.json"), must(process.execPath, [LINT_CONFIG], app));
  rmSync(path.join(app, invalid));
}

for (const manager of ["npm", "pnpm"] as const) {
  console.log(`\n== consumer: ${manager}`);
  const app = path.join(work, `app-${manager}`);
  mkdirSync(path.join(app, "studio/src/motion"), { recursive: true });
  writeFileSync(
    path.join(app, "package.json"),
    JSON.stringify(
      {
        name: `smoke-${manager}`,
        private: true,
        type: "module",
        scripts: { "lint:config": `node ${LINT_CONFIG} > .oxlintrc.json` },
        devDependencies: { "@opendesignai/harness": `file:${tarball}`, oxlint: OXLINT_VERSION },
      },
      null,
      2,
    ),
  );
  writeFileSync(path.join(app, "studio/src/motion/Shell.tsx"), SOURCE);
  writeFileSync(path.join(app, "studio/src/motion/math.ts"), mathSource("score"));
  writeFileSync(path.join(app, "studio/src/main.ts"), MAIN_SOURCE);
  // The consumer's own knip configuration, which od-harness unused uses.
  writeFileSync(
    path.join(app, "knip.json"),
    JSON.stringify({
      entry: ["studio/src/main.ts"],
      project: ["studio/src/**/*.{ts,tsx}", LINT_CONFIG],
    }),
  );
  // The consumer's root config does not set reportUnusedDisableDirectives; the base preset does.
  writeFileSync(path.join(app, "studio/src/Unused.ts"), UNUSED_SOURCE);
  writeFileSync(path.join(app, "studio/src/RuleLess.ts"), RULE_LESS_SOURCE);
  writeFileSync(path.join(app, "studio/src/Clock.tsx"), COMPILER_SOURCE);
  writeFileSync(
    path.join(app, "react-compiler.oxlintrc.json"),
    JSON.stringify({
      extends: [
        "./node_modules/@opendesignai/harness/presets/base.json",
        "./node_modules/@opendesignai/harness/presets/react-compiler.json",
      ],
    }),
  );
  // The base preset turns od/no-cjk-literal off in tests and fixtures.
  mkdirSync(path.join(app, "studio/src/__fixtures__"), { recursive: true });
  writeFileSync(path.join(app, "studio/src/motion/Shell.test.ts"), CJK_SOURCE);
  writeFileSync(path.join(app, "studio/src/__fixtures__/copy.ts"), CJK_SOURCE);
  if (manager === "npm") must("npm", ["install", "--no-audit", "--no-fund"], app);
  else must(pnpm, ["install", "--config.confirmModulesPurge=false"], app);
  writeLintConfig(app);
  // The eslint-comments plugin is bundled into dist, so its peer dependency eslint is not installed.
  const installed =
    manager === "pnpm"
      ? readdirSync(path.join(app, "node_modules/.pnpm"))
      : readdirSync(path.join(app, "node_modules")).flatMap((name) =>
          name.startsWith("@")
            ? readdirSync(path.join(app, "node_modules", name)).map((sub) => `${name}/${sub}`)
            : [name],
        );
  for (const tool of ["jscpd", "knip"]) {
    check(
      `${tool} is an optional peer and absent from the default install`,
      manifest.peerDependencies[tool] === "*" &&
        manifest.peerDependenciesMeta[tool]?.optional === true &&
        !installed.some((name) => name === tool || name.startsWith(`${tool}@`)),
    );
  }
  const eslintPackages = installed.filter((name) =>
    /^(?:eslint|@eslint(?:-community)?[+/][^@]+)(?:@|$)/.test(name),
  );
  check(
    "installing the harness installs no eslint package",
    eslintPackages.length === 0,
    eslintPackages.join(", "),
  );

  // The public entry exports the plugin and VERSION; the plugin file the base preset loads exports
  // the plugin alone (no internal helpers).
  const commentsUrl = pathToFileURL(
    path.join(app, "node_modules/@opendesignai/harness/dist/eslint-comments.mjs"),
  ).href;
  const exported = run(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const lib = await import("@opendesignai/harness");
const comments = await import(${JSON.stringify(commentsUrl)});
console.log(JSON.stringify([Object.keys(lib).toSorted(), Object.keys(comments)]));`,
    ],
    app,
  );
  check(
    "the package exports the plugin and VERSION; dist/eslint-comments.mjs only the plugin",
    exported.stdout.trim() === JSON.stringify([["VERSION", "default"], ["default"]]),
    exported.stdout.trim() || exported.stderr.trim(),
  );

  const report = run(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import * as report from "@opendesignai/harness/report";
console.log(JSON.stringify(Object.keys(report).toSorted()));
report.reportDiagnostic({ file: "src/smoke.ts", kind: "smoke", message: "Packed reporter." });`,
    ],
    app,
    { ...process.env, GITHUB_ACTIONS: "true" },
  );
  check(
    "the packed reporter exports only reportDiagnostic",
    report.stdout.trim() === JSON.stringify(["reportDiagnostic"]),
    report.stdout.trim() || report.stderr.trim(),
  );
  check(
    "the packed reporter renders text and a GitHub annotation",
    report.status === 0 &&
      report.stderr.trim() ===
        '"src/smoke.ts": Violation: Packed reporter.\n::error file=src/smoke.ts,line=1::Violation: Packed reporter.',
    report.stderr.trim(),
  );

  const oxlint = path.join(app, "node_modules/.bin/oxlint");
  const lint = run(oxlint, ["-f", "json", "studio"], app);
  let diagnostics: Diagnostic[] = [];
  try {
    diagnostics = (JSON.parse(lint.stdout) as { diagnostics: Diagnostic[] }).diagnostics;
  } catch {
    check("oxlint output is JSON", false, lint.stderr || lint.stdout);
  }
  const codes = diagnostics.map((d) => d.code ?? "");
  for (const code of [
    "od(no-raw-storage)",
    "od(no-locale-branch)",
    "od(no-api-path-literal)",
    "od(no-cjk-literal)",
    "od(no-shell-imports-product)",
    "eslint-comments(no-restricted-disable)",
  ]) {
    check(`reports ${code}`, codes.includes(code));
  }
  check("lint fails on violations", lint.status === 1, `exit ${lint.status}`);
  check(
    "reports unused disable directives as errors (set by the base preset)",
    diagnostics.some(
      (d) =>
        d.filename === "studio/src/Unused.ts" &&
        d.severity === "error" &&
        ruleOf(d) === UNUSED_DIRECTIVE,
    ),
  );
  const ruleLess = diagnostics
    .filter((d) => d.filename === "studio/src/RuleLess.ts")
    .map((d) => `${d.labels?.[0]?.span.line ?? 0} ${ruleOf(d)}`);
  check(
    "a disable comment without rule names is rejected and does not crash the JS plugins",
    ruleLess.includes("1 eslint-comments/no-restricted-disable") &&
      ruleLess.includes("4 od/no-raw-storage") &&
      !diagnostics.some((d) => ruleOf(d) === PARSE_OR_CONFIG_ERROR),
    ruleLess.join(", "),
  );
  check(
    "od/no-cjk-literal is off in tests and fixtures",
    !diagnostics.some(
      (d) =>
        d.code === "od(no-cjk-literal)" &&
        (d.filename?.endsWith(".test.ts") || d.filename?.includes("__fixtures__")),
    ),
  );
  check(
    "base does not report the React Compiler rules",
    !diagnostics.some((d) => COMPILER_CODES.includes(d.code ?? "")),
  );
  const compiler = run(
    oxlint,
    ["-c", "react-compiler.oxlintrc.json", "-f", "json", "studio/src/Clock.tsx"],
    app,
  );
  const compilerCodes = new Set(
    (JSON.parse(compiler.stdout) as { diagnostics: Diagnostic[] }).diagnostics.map((d) => d.code),
  );
  check(
    "the react-compiler preset reports them",
    COMPILER_CODES.every((code) => compilerCodes.has(code)),
    [...compilerCodes].join(", "),
  );
  for (const preset of ["react-compiler", "strict-types", "testing", "type-aware"]) {
    const subpath = `presets/${preset}.json`;
    const specifier = `@opendesignai/harness/${subpath}`;
    const resolved = run(process.execPath, ["-p", `require.resolve("${specifier}")`], app);
    check(
      `exports resolve ${specifier}`,
      resolved.status === 0 && resolved.stdout.trim().endsWith(subpath),
      resolved.stdout.trim() || resolved.stderr.trim(),
    );
  }
  // Unused and rule-less directives are removed in the adoption change, not baselined.
  rmSync(path.join(app, "studio/src/Unused.ts"));
  rmSync(path.join(app, "studio/src/RuleLess.ts"));
  rmSync(path.join(app, "studio/src/Clock.tsx"));

  must("git", ["init", "-q", "-b", "main"], app);
  const hook = run(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
      import { spawnSync } from "node:child_process";
      import { hookCommand } from "@opendesignai/harness/hook";
      const hook = hookCommand("codex", "pre-bash");
      const result = spawnSync(hook.command, {
        shell: true,
        encoding: "utf8",
        input: JSON.stringify({
          cwd: process.cwd(),
          tool_name: "Bash",
          tool_input: { command: "git commit --no-verify" },
        }),
      });
      if (result.status !== 0) throw new Error(result.stderr);
      process.stdout.write(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision);
    `,
    ],
    app,
  );
  check(
    "the packed hook launcher denies a protected operation",
    hook.status === 0 && hook.stdout === "deny",
    hook.stderr.trim(),
  );
  must("git", ["config", "user.email", "smoke@example.invalid"], app);
  must("git", ["config", "user.name", "smoke"], app);
  writeFileSync(path.join(app, ".gitignore"), "node_modules/\n");
  writeFileSync(path.join(app, "AGENTS.md"), "# Smoke test project\n");
  const cli = path.join(app, "node_modules/.bin/od-harness");
  const version = run(cli, ["--version"], app);
  check(
    "od-harness --version prints the packed version",
    version.status === 0 && version.stdout.trim() === manifest.version,
    `exit ${version.status}: ${version.stdout.trim() || version.stderr.trim()}`,
  );
  const init = run(cli, ["init"], app);
  check(
    `the packed CLI installs byte-identical skill copies (${manager})`,
    init.status === 0 &&
      ["od-feature-intake", "od-pre-pr-review"].every((skill) => {
        const file = path.join("skills", skill, "SKILL.md");
        const bundled = readFileSync(path.join(root, file));
        return [".agents", ".claude"].every((directory) =>
          bundled.equals(readFileSync(path.join(app, directory, file))),
        );
      }),
    init.stderr.trim(),
  );
  check(
    `the packed CLI installs the review skill reference (${manager})`,
    init.status === 0 &&
      readFileSync(path.join(app, ".agents", skillReference), "utf8") ===
        readFileSync(path.join(root, skillReference), "utf8"),
    init.stderr.trim(),
  );
  const docs = run(cli, ["agents", "docs"], app);
  check(
    `od-harness agents docs passes after init (${manager})`,
    docs.status === 0,
    docs.stdout.trim() || docs.stderr.trim(),
  );

  // --suppress-all freezes every current diagnostic, including the rejected disable comment;
  // after that only new violations fail, and `ratchet` stops the baseline from growing.
  const suppress = run(oxlint, ["--suppress-all", "studio"], app);
  const relint = run(oxlint, ["studio"], app);
  check(
    "suppress-all, then lint passes",
    suppress.status === 0 && relint.status === 0,
    `exit ${relint.status}`,
  );
  // Check unused against a base that predates the typed config script.
  must("git", ["add", "-A", "--", ".", `:(exclude)${LINT_CONFIG}`], app);
  must("git", ["commit", "-q", "-m", "adopt"], app);
  must("git", ["commit", "-q", "--allow-empty", "-m", "CI head"], app);
  must("git", ["add", "--", LINT_CONFIG], app);
  const size = run(cli, ["size", "--base", "HEAD^"], app);
  check("od-harness size passes on a small project", size.status === 0, size.stdout.trim());
  const ratchet = run(cli, ["ratchet", "--base", "HEAD^"], app);
  check(
    "od-harness ratchet passes against the adoption baseline",
    ratchet.status === 0,
    ratchet.stdout.trim().split("\n").pop(),
  );

  const tools: string[] = [];
  for (const [gate, tool] of [
    ["clones", "jscpd"],
    ["unused", "knip"],
  ] as const) {
    const spec = `${tool}@${manifest.devDependencies[tool]}`;
    tools.push(spec);
    const missing = run(cli, [gate, "--base", "HEAD^"], app);
    check(
      `${gate} exits 2 with installation instructions when ${tool} is missing`,
      missing.status === 2 &&
        missing.stderr.trim() ===
          `od-harness ${gate}: ${tool} could not be resolved. Install the gate tool with \`npm install -D -E ${spec}\` or \`pnpm add -D -E ${spec}\`.`,
      missing.stderr.trim(),
    );
  }
  const advice = runGates(app, manager, "HEAD^", true);
  check(
    "advisory gates mark both missing tools unverified",
    advice.status === 2 &&
      ["clones", "unused"].every((gate) =>
        advice.output
          .split("\n")
          .some(
            (line) => line.includes("Unverified (exit 2)") && line.includes(`od-harness ${gate} `),
          ),
      ),
    advice.status === 2 ? "" : advice.output.slice(-800),
  );
  must(manager === "npm" ? "npm" : pnpm, ["add", "-D", "-E", ...tools], app);
  must(
    "git",
    ["add", "package.json", manager === "npm" ? "package-lock.json" : "pnpm-lock.yaml"],
    app,
  );
  const gates = runGates(app, manager);
  check(
    `gates.yml gates pass with a new ${LINT_CONFIG} registered in scripts (${manager})`,
    gates.status === 0 && gates.ran.length === 6,
    gates.status === 0 ? gates.ran.join("; ") : gates.output.slice(-800),
  );
  must("git", ["commit", "-q", "-m", "Add typed lint configuration"], app);

  for (const [config, contents, offendingPath] of [
    ["studio/src/.oxlintrc.json", '{"rules":{"no-console":"off"}}\n', "studio/src/.oxlintrc.json"],
    [".eslintignore", "studio/src/motion/\n", ".eslintignore"],
    [".gitignore", "node_modules/\nstudio/src/motion/math.ts\n", "studio/src/motion/math.ts"],
  ] as const) {
    writeFileSync(path.join(app, config), contents);
    must("git", ["add", "--", config], app);
    const scope = run(cli, ["lint-scope"], app, { ...process.env, GITHUB_ACTIONS: "true" });
    check(
      `od-harness lint-scope rejects ${config} hiding lint`,
      scope.status === 1 && scope.stderr.includes(`${JSON.stringify(offendingPath)}: Violation:`),
      `exit ${scope.status}: ${scope.stderr.split("\n")[1] ?? scope.stderr}`,
    );
    check(
      `od-harness lint-scope annotates ${offendingPath} on GitHub Actions`,
      scope.stderr.includes(`::error file=${offendingPath},line=1::Violation:`),
    );
    must("git", ["restore", "--staged", "--", config], app);
    if (config === ".gitignore") must("git", ["restore", "--", config], app);
    else rmSync(path.join(app, config));
  }

  writeFileSync(
    path.join(app, "studio/src/motion/Shell.tsx"),
    `${SOURCE}export const more = sessionStorage.length;\n`,
  );
  must("git", ["commit", "-q", "--allow-empty", "-m", "CI head"], app);
  const annotated = runGates(app, manager);
  check(
    "gates.yml fails and annotates a new Oxlint violation beyond the baseline",
    annotated.status === 1 &&
      /::error file=studio\/src\/motion\/Shell\.tsx,line=\d+,[^\n]*od\(no-raw-storage\)/.test(
        annotated.output,
      ),
    annotated.output.split("\n").find((line) => line.startsWith("::error file=")) ??
      "no annotation",
  );
  writeFileSync(path.join(app, "studio/src/motion/Shell.tsx"), SOURCE);

  // od-harness clones: a copied function fails; od-harness unused: a new unused export fails.
  writeFileSync(path.join(app, "studio/src/motion/copy.ts"), mathSource("scoreAgain"));
  const clones = run(cli, ["clones", "--base", "HEAD^"], app);
  check(
    "od-harness clones fails on a new duplicated fragment",
    clones.status === 1 && clones.stderr.includes("A new duplicated fragment"),
    `exit ${clones.status}: ${clones.stderr.split("\n")[1] ?? clones.stderr}`,
  );
  rmSync(path.join(app, "studio/src/motion/copy.ts"));
  writeFileSync(
    path.join(app, "studio/src/motion/math.ts"),
    `${mathSource("score")}export const unusedHelper = 1;\n`,
  );
  const unused = run(cli, ["unused", "--base", "HEAD^"], app);
  check(
    "od-harness unused fails on a new unused export",
    unused.status === 1 && /studio\/src\/motion\/math\.ts:\d+ unusedHelper/.test(unused.stderr),
    `exit ${unused.status}: ${unused.stderr.slice(0, 300)}`,
  );
  writeFileSync(path.join(app, "studio/src/motion/math.ts"), mathSource("score"));

  // Moving a file with baselined debt: `baseline move` takes its entries along and writes nothing
  // but the baselines, then every gate passes against the commit before the move.
  mkdirSync(path.join(app, "studio/src/shell"), { recursive: true });
  must("git", ["mv", "studio/src/motion/Shell.tsx", "studio/src/shell/Shell.tsx"], app);
  writeFileSync(
    path.join(app, "studio/src/shell/Shell.tsx"),
    SOURCE.replace("./game/GameStudio", "../motion/game/GameStudio"),
  );
  const beforeMove = run(oxlint, ["studio"], app);
  const untracked = (): string =>
    run("git", ["ls-files", "--others", "--exclude-standard"], app).stdout;
  const untrackedBefore = untracked();
  const move = run(
    cli,
    ["baseline", "move", "studio/src/motion/Shell.tsx", "studio/src/shell/Shell.tsx"],
    app,
  );
  const afterMove = run(oxlint, ["studio"], app);
  const untrackedAfter = untracked();
  const created = untrackedAfter !== untrackedBefore;
  must("git", ["add", "-A"], app);
  must("git", ["commit", "-q", "-m", "move the shell"], app);
  const moved = runGates(app, manager, "HEAD~1");
  check(
    "a moved file loses its baseline until `od-harness baseline move` (which adds no file), then every gate passes",
    beforeMove.status === 1 &&
      move.status === 0 &&
      !created &&
      afterMove.status === 0 &&
      moved.status === 0,
    `oxlint ${beforeMove.status} → move ${move.status}${created ? ` (untracked files: ${untrackedAfter.trim()})` : ""} → oxlint ${afterMove.status} → gates ${moved.status}: ${moved.status === 0 ? moved.ran.join("; ") : moved.output.slice(-800)}`,
  );

  // A baseline that grows fails the ratchet.
  must("git", ["commit", "-q", "--allow-empty", "-m", "CI head"], app);
  const suppressionsFile = path.join(app, "oxlint-suppressions.json");
  const baseline = JSON.parse(readFileSync(suppressionsFile, "utf8")) as Record<
    string,
    Record<string, { count: number }>
  >;
  const entry = baseline["studio/src/shell/Shell.tsx"]?.["od/no-raw-storage"];
  if (entry) entry.count++;
  writeFileSync(suppressionsFile, JSON.stringify(baseline, null, 2));
  const grown = run(cli, ["ratchet", "--base", "HEAD^"], app);
  check(
    "od-harness ratchet fails when the baseline grows",
    entry !== undefined && grown.status === 1 && grown.stderr.includes("od/no-raw-storage grew"),
    `exit ${grown.status}`,
  );

  // A new rule ID enters the baseline only with the .oxlintrc.json change that turns the rule on,
  // judged from the effective configurations: the presets and plugins of both sides load from
  // this node_modules.
  must("git", ["checkout", "--", "oxlint-suppressions.json"], app);
  const configFile = path.join(app, ".oxlintrc.json");
  const lintConfig = JSON.parse(readFileSync(configFile, "utf8")) as {
    rules: Record<string, unknown>;
  };
  const withNewRule = JSON.parse(readFileSync(suppressionsFile, "utf8")) as typeof baseline;
  withNewRule["studio/src/shell/Shell.tsx"] = {
    ...withNewRule["studio/src/shell/Shell.tsx"],
    "no-console": { count: 1 },
  };
  writeFileSync(suppressionsFile, JSON.stringify(withNewRule, null, 2));
  writeFileSync(configFile, JSON.stringify({ ...lintConfig, ignorePatterns: ["tmp/**"] }));
  const unrelated = run(cli, ["ratchet", "--base", "HEAD^"], app);
  writeFileSync(
    configFile,
    JSON.stringify({ ...lintConfig, rules: { ...lintConfig.rules, "no-console": "error" } }),
  );
  const turnedOn = run(cli, ["ratchet", "--base", "HEAD^"], app);
  const effective = "compared the effective configurations (oxlint --print-config)";
  check(
    "a new rule ID enters the baseline only with the .oxlintrc.json change that turns it on",
    unrelated.status === 1 &&
      unrelated.stderr.includes(`does not turn it on (${effective})`) &&
      turnedOn.status === 0 &&
      turnedOn.stdout.includes(
        `no-console: enters the baseline with 1 (allowed: .oxlintrc.json turns it on in this change (${effective})`,
      ),
    `unrelated config change: exit ${unrelated.status}; turning no-console on: exit ${turnedOn.status}: ${`${turnedOn.stdout}${turnedOn.stderr}`.slice(0, 400)}`,
  );
  must("git", ["checkout", "--", "oxlint-suppressions.json", ".oxlintrc.json"], app);
}

if (keep) console.log(`\nkept ${work}`);
else rmSync(work, { recursive: true, force: true });
if (failures.length > 0) {
  console.error(`\n${failures.length} smoke check(s) failed`);
  process.exit(1);
}
console.log("\nsmoke: all checks passed");
