// Pack the package, install the tarball into fresh npm and pnpm projects, extend the presets and
// check that Oxlint reports od rules and that the od-harness CLI works. Run: pnpm smoke [--keep]
// Needs network access (the consumer installs oxlint and the eslint-comments plugin).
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
import { parse } from "yaml";
import {
  type Diagnostic,
  PARSE_OR_CONFIG_ERROR,
  UNUSED_DIRECTIVE,
  ruleOf,
} from "./lib/oxlint-diagnostics.ts";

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
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(cmd, args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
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

// The "Run gates" step of gates.yml with lint, size and ratchet on and no extra commands. When
// this script runs under pnpm, `pnpm` is that pnpm (an exported function wins over PATH).
const GATE_SCRIPT =
  (
    parse(readFileSync(path.join(root, ".github/workflows/gates.yml"), "utf8")) as {
      jobs: { "harness-gates": { steps: { name?: string; run?: string }[] } };
    }
  ).jobs["harness-gates"].steps.find((step) => step.name === "Run gates")?.run ?? "exit 1";

function runGates(
  cwd: string,
  manager: "npm" | "pnpm",
): { status: number; ran: string[]; output: string } {
  const summary = path.join(cwd, "..", `gates-summary-${manager}.md`);
  const pnpmFunction = pnpm === "pnpm" ? "" : `pnpm() { "${pnpm}" "$@"; }\nexport -f pnpm\n`;
  const result = spawnSync("bash", ["-e", "-c", `${pnpmFunction}${GATE_SCRIPT}`], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      MANAGER: manager,
      HARNESS_LINT: "true",
      HARNESS_SIZE: "true",
      HARNESS_RATCHET: "true",
      HARNESS_COMMANDS: "",
      HARNESS_BASE_REF: "HEAD",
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
check("the tarball contains LICENSE", packed.includes("package/LICENSE"));
check(
  "the tarball leaves out docs/upstream (issue drafts)",
  !packed.some((f) => f.startsWith("package/docs/upstream/")),
);
const manifest = JSON.parse(
  must("tar", ["-xzOf", tarball, "package/package.json"], work),
) as Record<string, unknown>;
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

// React Compiler rules (react/refs, react/purity): only the opt-in react-compiler preset reports them.
const COMPILER_SOURCE = `import { useRef } from "react";
export function Clock() {
  const ref = useRef(0);
  return <div>{ref.current}{Date.now()}</div>;
}
`;
const COMPILER_CODES = ["react(refs)", "react(purity)"];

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
        devDependencies: { "@opendesignai/harness": `file:${tarball}`, oxlint: OXLINT_VERSION },
      },
      null,
      2,
    ),
  );
  writeFileSync(
    path.join(app, ".oxlintrc.json"),
    JSON.stringify(
      {
        extends: [
          "./node_modules/@opendesignai/harness/presets/base.json",
          "./node_modules/@opendesignai/harness/presets/platform-boundary.json",
        ],
        rules: {
          "od/no-shell-imports-product": [
            "error",
            { shell: ["studio/src/"], product: ["studio/src/motion/game/"] },
          ],
        },
      },
      null,
      2,
    ),
  );
  writeFileSync(path.join(app, "studio/src/motion/Shell.tsx"), SOURCE);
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
  const resolved = run(
    process.execPath,
    ["-p", 'require.resolve("@opendesignai/harness/presets/react-compiler.json")'],
    app,
  );
  check(
    "exports resolve @opendesignai/harness/presets/react-compiler.json",
    resolved.status === 0 && resolved.stdout.trim().endsWith("presets/react-compiler.json"),
    resolved.stdout.trim() || resolved.stderr.trim(),
  );
  // Unused and rule-less directives are removed in the adoption change, not baselined.
  rmSync(path.join(app, "studio/src/Unused.ts"));
  rmSync(path.join(app, "studio/src/RuleLess.ts"));
  rmSync(path.join(app, "studio/src/Clock.tsx"));

  must("git", ["init", "-q", "-b", "main"], app);
  must("git", ["config", "user.email", "smoke@example.invalid"], app);
  must("git", ["config", "user.name", "smoke"], app);
  writeFileSync(path.join(app, ".gitignore"), "node_modules/\n");
  const cli = path.join(app, "node_modules/.bin/od-harness");
  const size = run(cli, ["size"], app);
  check("od-harness size passes on a small project", size.status === 0, size.stdout.trim());

  // --suppress-all freezes every current diagnostic, including the rejected disable comment;
  // after that only new violations fail, and `ratchet` stops the baseline from growing.
  const suppress = run(oxlint, ["--suppress-all", "studio"], app);
  const relint = run(oxlint, ["studio"], app);
  check(
    "suppress-all, then lint passes",
    suppress.status === 0 && relint.status === 0,
    `exit ${relint.status}`,
  );
  writeFileSync(
    path.join(app, "studio/src/motion/Shell.tsx"),
    `${SOURCE}export const more = sessionStorage.length;\n`,
  );
  const added = run(oxlint, ["studio"], app);
  check("a new violation beyond the baseline fails", added.status === 1, `exit ${added.status}`);
  writeFileSync(path.join(app, "studio/src/motion/Shell.tsx"), SOURCE);
  must("git", ["add", "-A"], app);
  must("git", ["commit", "-q", "-m", "adopt"], app);
  const ratchet = run(cli, ["ratchet", "--base", "HEAD"], app);
  check(
    "od-harness ratchet passes against itself",
    ratchet.status === 0,
    ratchet.stdout.trim().split("\n").pop(),
  );

  // The default gates of gates.yml, run with this package manager's exec command.
  const gates = runGates(app, manager);
  check(
    `gates.yml default gates pass (${manager === "pnpm" ? "pnpm exec" : "npx --no-install"})`,
    gates.status === 0 && gates.ran.length === 3,
    gates.ran.join("; ") || gates.output.slice(-500),
  );

  // A baseline that grows fails the ratchet.
  const suppressionsFile = path.join(app, "oxlint-suppressions.json");
  const baseline = JSON.parse(readFileSync(suppressionsFile, "utf8")) as Record<
    string,
    Record<string, { count: number }>
  >;
  const entry = baseline["studio/src/motion/Shell.tsx"]?.["od/no-raw-storage"];
  if (entry) entry.count++;
  writeFileSync(suppressionsFile, JSON.stringify(baseline, null, 2));
  const grown = run(cli, ["ratchet", "--base", "HEAD"], app);
  check(
    "od-harness ratchet fails when the baseline grows",
    entry !== undefined && grown.status === 1 && grown.stderr.includes("od/no-raw-storage grew"),
    `exit ${grown.status}`,
  );
}

if (keep) console.log(`\nkept ${work}`);
else rmSync(work, { recursive: true, force: true });
if (failures.length > 0) {
  console.error(`\n${failures.length} smoke check(s) failed`);
  process.exit(1);
}
console.log("\nsmoke: all checks passed");
