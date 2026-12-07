// The rule presets work under Oxlint: od rules, native correctness rules, React hooks rules and
// the ban on inline disables are all active, and the React Compiler rules only run with the
// react-compiler preset. (scripts/smoke-pack.ts repeats this against the packed tarball, where
// presets/base.json loads dist/plugin.mjs and dist/eslint-comments.mjs.)
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PARSE_OR_CONFIG_ERROR, ruleOf } from "../scripts/lib/oxlint-diagnostics.ts";

const require = createRequire(import.meta.url);
const OXLINT = path.join(path.dirname(require.resolve("oxlint/package.json")), "bin/oxlint");
const root = path.resolve(import.meta.dirname, "..");

const SOURCE = `import { useState } from "react";
import { GameStudio } from "./game/GameStudio";
// eslint-disable-next-line od/no-raw-storage
export const a = localStorage.getItem("a");
// oxlint-disable-next-line od/no-raw-fetch
export const b = fetch("/x");
export function C({ on }: { on: boolean }) {
  // eslint-disable-next-line react-hooks/rules-of-hooks
  if (on) useState(0);
  if (on) useState(1);
  return GameStudio;
}
export const same = () => { debugger; };
// eslint-disable-next-line no-console
export const d = 1;
export const controlChars = /[\\x00-\\x1f]/;
`;

// Disable comments that name no rule. Line 1 is the case that used to crash the JS plugins.
const RULE_LESS: Record<string, string> = {
  "block.ts": `/* eslint-disable */
export const a = localStorage.getItem("a");
/* eslint-enable */
export const b = localStorage.getItem("b");
`,
  "whole-file.ts": `/* eslint-disable */
export const a = localStorage.getItem("a");
`,
  "next-line.ts": `// eslint-disable-next-line
export const a = localStorage.getItem("a");
export const b = localStorage.getItem("b");
`,
  "same-line.ts": `export const a = localStorage.getItem("a"); // eslint-disable-line
export const b = localStorage.getItem("b");
`,
  "oxlint-block.ts": `/* oxlint-disable */
export const a = localStorage.getItem("a");
/* oxlint-enable */
export const b = localStorage.getItem("b");
`,
  "oxlint-next-line.ts": `export const z = 1;
// oxlint-disable-next-line
export const a = localStorage.getItem("a");
export const b = localStorage.getItem("b");
`,
  "indented.ts": `export function f() {
  /* eslint-disable */
  return localStorage.getItem("a");
}
`,
};

// Every rule the presets protect from inline disables, with code that triggers it on the line
// after `before`. Oxlint 1.96 lets a directive name a native rule bare or behind any prefix
// (`rules-of-hooks`, `x/rules-of-hooks`), and a JS plugin rule only as `<plugin>/<rule>`.
// [rule, diagnostic code, before, target]
const GUARDED: [string, string, string, string][] = [
  [
    "od/no-product-literal",
    "od(no-product-literal)",
    "",
    'export const p = (id: string) => id === "opengame";',
  ],
  ["od/no-product-token", "od(no-product-token)", "", 'export const p = "OpenMotion";'],
  [
    "od/no-shell-imports-product",
    "od(no-shell-imports-product)",
    "",
    'import { G } from "../motion/game/G";\nexport { G };',
  ],
  [
    "od/no-locale-branch",
    "od(no-locale-branch)",
    "",
    'export const t = (isZh: boolean) => (isZh ? "a" : "b");',
  ],
  ["od/no-raw-storage", "od(no-raw-storage)", "", 'export const a = localStorage.getItem("a");'],
  [
    "od/no-swallowed-catch",
    "od(no-swallowed-catch)",
    "",
    "export const s = (p: Promise<number>) => p.catch(() => null);",
  ],
  ["od/no-raw-fetch", "od(no-raw-fetch)", "", 'export const f = fetch("/x");'],
  ["od/no-api-path-literal", "od(no-api-path-literal)", "", 'export const u = "/api/users";'],
  ["od/no-window-bus", "od(no-window-bus)", "", 'export const e = new CustomEvent("x");'],
  ["od/no-process-env", "od(no-process-env)", "", "export const v = process.env.X;"],
  [
    "od/no-error-message-match",
    "od(no-error-message-match)",
    "",
    'export const m = (err: Error) => err.message.includes("x");',
  ],
  ["od/no-cjk-literal", "od(no-cjk-literal)", "", 'export const c = "标题";'],
  ["od/no-constant-flag", "od(no-constant-flag)", "", "export const fooEnabled = true;"],
  [
    "react/rules-of-hooks",
    "react-hooks(rules-of-hooks)",
    'import { useState } from "react";\nexport function C({ on }: { on: boolean }) {\n',
    "  if (on) useState(0);\n  return null;\n}",
  ],
];
// The guards themselves: a block directive that turns one off, then a rule-less directive.
const GUARDS: [string, string][] = [
  ["eslint-comments/no-restricted-disable", "eslint-comments(no-restricted-disable)"],
  ["unicorn/no-abusive-eslint-disable", "unicorn(no-abusive-eslint-disable)"],
];
interface DisableCase {
  file: string;
  directive: string;
  rule: string;
  directiveLine: number;
  /** What a directive that took effect would hide: `<line> <code>`. */
  hidden: string;
  text: string;
}
const DISABLE_CASES: DisableCase[] = [
  ...GUARDED,
  ...GUARDS.map(([id, code]) => [id, code, "", ""] as const),
].flatMap(([rule, code, before, target]) => {
  const bare = rule.slice(rule.indexOf("/") + 1);
  const guard = GUARDS.some(([id]) => id === rule);
  return [rule, bare, `x/${bare}`].flatMap((name, variant) =>
    (["eslint", "oxlint"] as const).map((style) => {
      const directive = guard
        ? `/* ${style}-disable ${name} */`
        : `// ${style}-disable-next-line ${name}`;
      const directiveLine = guard ? 1 : before.split("\n").length;
      const text = guard
        ? `${directive}\n/* ${style}-disable */\nexport const a = localStorage.getItem("a");\n`
        : `${before}${directive}\n${target}\n`;
      return {
        file: `studio/src/disable/${bare}.${["full", "bare", "prefixed"][variant]}.${style}.tsx`,
        directive,
        rule,
        directiveLine,
        hidden: `${directiveLine + 1} ${code}`,
        text,
      };
    }),
  );
});

// Only a warning: the base preset's denyWarnings makes it fail the run.
const WARN_FILE = "studio/src/warn/Warn.ts";
const WARN_SOURCE = "export const fooEnabled = true;\n";

// CJK copy where the base preset turns od/no-cjk-literal off (tests, fixtures) and where it does not.
const CJK = 'export const title = "标题";\n';
const CJK_FILES: [string, boolean][] = [
  ["studio/src/copy.ts", true],
  ["studio/src/copy.test.ts", false],
  ["studio/src/copy.spec.tsx", false],
  ["studio/src/__tests__/helpers.ts", false],
  ["studio/src/__fixtures__/copy.ts", false],
  ["studio/src/fixtures/copy.ts", false],
];

const PRODUCT_TOKEN_FILES: [string, boolean][] = [
  ["studio/src/product-token.ts", true],
  ["studio/src/fixtures-tools/product-token.ts", true],
  ["studio/src/product-token.stories.tsx", true],
  ["studio/product-token.test.ts", false],
  ["studio/src/product-token.spec.tsx", false],
  ["studio/src/product-token.fixture.ts", false],
  ["studio/src/__tests__/product-token.ts", false],
  ["studio/src/__fixtures__/product-token.ts", false],
  ["studio/src/__mocks__/product-token.ts", false],
  ["studio/src/fixtures/product-token.ts", false],
  ["studio/src/e2e/product-token.ts", false],
];

// One component per React Compiler-derived rule; each is reported only with the react-compiler preset.
const COMPILER_FILE = "studio/src/compiler/Compiler.tsx";
const COMPILER_SOURCE = `import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useForm } from "react-hook-form";

type Agent = { id: string; models: { id: string; reasoning: string[] }[] };

export function Refs() {
  const ref = useRef(0);
  return <div>{ref.current}</div>;
}

export function SetStateInEffect() {
  const [value, setValue] = useState(0);
  useEffect(() => {
    setValue(1);
  }, []);
  return <div>{value}</div>;
}

export function Immutability(props: { items: number[] }) {
  props.items = [];
  return <div />;
}

export function Purity() {
  return <div>{Date.now()}</div>;
}

export function UseMemo() {
  const value = useMemo((x: number) => x, []);
  return <div>{value}</div>;
}

export function IncompatibleLibrary() {
  const { watch } = useForm();
  return <div>{watch("x")}</div>;
}

export function StaticComponents() {
  const Inner = () => <div />;
  return <Inner />;
}

export function UnsupportedSyntax() {
  eval("0");
  return <div />;
}

type Props = { agents: Agent[]; onChanged: (next: number) => void };

export function PreserveManualMemoization({ agents, onChanged }: Props) {
  const codex = agents.find((agent) => agent.id === "codex");
  const [chat, setChat] = useState(0);
  const [model] = useState("default");
  const efforts = codex?.models.find((m) => m.id === model)?.reasoning ?? [];
  const mounted = useRef(true);
  const latest = useRef(0);
  const accept = useCallback(
    (next: number) => {
      if (mounted.current) {
        latest.current = next;
        setChat(next);
        onChanged(next);
      }
    },
    [onChanged],
  );
  return <div onClick={() => accept(chat)}>{efforts.length}</div>;
}
`;
const COMPILER_CODES = [
  "react(refs)",
  "react(set-state-in-effect)",
  "react(immutability)",
  "react(preserve-manual-memoization)",
  "react(purity)",
  "react(use-memo)",
  "react(incompatible-library)",
  "react(static-components)",
  "react(unsupported-syntax)",
];

const SUSPICIOUS_FILE = "studio/src/compiler/Suspicious.tsx";
const SUSPICIOUS_SOURCE = `import { useEffect, useMemo } from "react";
import Child from "./Child";

export function EffectDependencies({ value, trigger }: { value: number; trigger: boolean }) {
  useEffect(() => {
    console.log(value);
  }, [value, trigger]);
  return null;
}

export function useConditional(condition: boolean) {
  if (condition) useEffect(() => {}, []);
}

export function MemoDependencies({ value, trigger }: { value: number; trigger: boolean }) {
  const doubled = useMemo(() => value * 2, [value, trigger]);
  return <div>{doubled}</div>;
}

export function DirectComponentCall() {
  return <>{Child()}</>;
}
`;
const SUSPICIOUS_CODES = [
  "react(capitalized-calls)",
  "react(exhaustive-effect-dependencies)",
  "react(hooks)",
  "react(memo-dependencies)",
];

// The 8 bypasses found against a consumer that extends only presets/rules/base.json (B18, B19,
// C05, D07-D10, E04), plus a glued `--` description on a native protected rule.
const NEL = "\u0085";
const HOOK_BODY =
  'import { useState } from "react";\nexport function C({ on }: { on: boolean }) {\n  if (on) useState(0);\n  return null;\n}\n';
interface SingleFileCase {
  id: string;
  file: string;
  text: string;
  targetLine: number;
  targetCode: string;
  expectMessage: RegExp;
}
const BASE_BYPASS_CASES: SingleFileCase[] = [
  {
    id: "B18",
    file: "base-bypass/B18.ts",
    text: `// oxlint-disable-next-line no-irregular-whitespace\n// oxlint-disable-next-line${NEL}od/no-raw-storage\nexport const a = localStorage.getItem("a");\n`,
    targetLine: 3,
    targetCode: "od(no-raw-storage)",
    expectMessage: /U\+0085/,
  },
  {
    id: "B19",
    file: "base-bypass/B19.ts",
    text: `/* eslint-disable no-irregular-whitespace */\n// eslint-disable-next-line${NEL}od/no-raw-storage\nexport const a = localStorage.getItem("a");\n`,
    targetLine: 3,
    targetCode: "od(no-raw-storage)",
    expectMessage: /U\+0085/,
  },
  {
    id: "C05",
    file: "base-bypass/C05.ts",
    text: 'export const a = localStorage.getItem("a"); /* oxlint-disable-line od/no-raw-storage\n*/\n',
    targetLine: 1,
    targetCode: "od(no-raw-storage)",
    expectMessage: /multi-line/i,
  },
  {
    id: "D07",
    file: "base-bypass/D07.ts",
    text: '/* oxlint-disable od/no-raw-storage, eslint-comments/no-restricted-disable */ /* oxlint-disable-line eslint-comments/no-restricted-disable */\nexport const a = localStorage.getItem("a");\n',
    targetLine: 2,
    targetCode: "od(no-raw-storage)",
    expectMessage: /eslint-comments\/no-restricted-disable/,
  },
  {
    id: "D08",
    file: "base-bypass/D08.ts",
    text: '/* eslint-disable od/no-raw-storage, eslint-comments/no-restricted-disable */ /* eslint-disable-line eslint-comments/no-restricted-disable */\nexport const a = localStorage.getItem("a");\n',
    targetLine: 2,
    targetCode: "od(no-raw-storage)",
    expectMessage: /eslint-comments\/no-restricted-disable/,
  },
  {
    id: "D09",
    file: "base-bypass/D09.ts",
    text: '/* oxlint-disable eslint-comments/no-restricted-disable, unicorn/no-abusive-eslint-disable */ /* oxlint-disable-line eslint-comments/no-restricted-disable */\n/* oxlint-disable */\nexport const a = localStorage.getItem("a");\nexport const b = fetch("/x");\n',
    targetLine: 3,
    targetCode: "od(no-raw-storage)",
    expectMessage: /eslint-comments\/no-restricted-disable/,
  },
  {
    id: "D10",
    file: "base-bypass/D10.tsx",
    text: `/* oxlint-disable rules-of-hooks, eslint-comments/no-restricted-disable */ /* oxlint-disable-line eslint-comments/no-restricted-disable */\n${HOOK_BODY}`,
    targetLine: 4,
    targetCode: "react-hooks(rules-of-hooks)",
    expectMessage: /eslint-comments\/no-restricted-disable/,
  },
  {
    id: "E04",
    file: "base-bypass/E04.tsx",
    text: 'export const X = () => (\n  <div>\n    {/* oxlint-disable od/no-raw-storage, eslint-comments/no-restricted-disable */}{/* oxlint-disable-line eslint-comments/no-restricted-disable */}\n    {localStorage.getItem("a")}\n  </div>\n);\n',
    targetLine: 4,
    targetCode: "od(no-raw-storage)",
    expectMessage: /eslint-comments\/no-restricted-disable/,
  },
  {
    id: "glued-desc",
    file: "base-bypass/glued-desc.tsx",
    text: 'import { useState } from "react";\nexport function C({ on }: { on: boolean }) {\n  // oxlint-disable-next-line rules-of-hooks--reason\n  if (on) useState(0);\n  return null;\n}\n',
    targetLine: 4,
    targetCode: "react-hooks(rules-of-hooks)",
    expectMessage: /rules-of-hooks/,
  },
];

// Malformed rule names (leading `/`, `./`, `../`, trailing comma) must report a clear diagnostic
// instead of letting `ignore` throw a TypeError/RangeError and drop the file's od/* diagnostics.
interface MalformedCase {
  id: string;
  file: string;
  text: string;
  expectMessage: RegExp;
  extraCode?: string;
}
const MALFORMED_RULE_CASES: MalformedCase[] = [
  {
    id: "A23",
    file: "base-malformed/A23.tsx",
    text: 'import { useState } from "react";\nexport function C({ on }: { on: boolean }) {\n  // oxlint-disable-next-line /rules-of-hooks\n  if (on) useState(0);\n  return null;\n}\n',
    expectMessage: /\/rules-of-hooks/,
  },
  {
    id: "A24",
    file: "base-malformed/A24.tsx",
    text: 'import { useState } from "react";\nexport function C({ on }: { on: boolean }) {\n  // eslint-disable-next-line ./rules-of-hooks\n  if (on) useState(0);\n  return null;\n}\n',
    expectMessage: /\.\/rules-of-hooks/,
  },
  {
    id: "dotdot",
    file: "base-malformed/dotdot.tsx",
    text: 'import { useState } from "react";\nexport function C({ on }: { on: boolean }) {\n  // oxlint-disable-next-line ../rules-of-hooks\n  if (on) useState(0);\n  return null;\n}\n',
    expectMessage: /\.\.\/rules-of-hooks/,
  },
  {
    id: "A25",
    file: "base-malformed/A25.ts",
    text: '// oxlint-disable-next-line od/no-raw-storage,\nexport const a = localStorage.getItem("a");\n',
    expectMessage: /comma|empty/i,
  },
  {
    id: "F05",
    file: "base-malformed/F05.ts",
    text: '// eslint-disable-next-line ./x\nexport const z = 1;\nexport const a = localStorage.getItem("a");\n',
    expectMessage: /\.\/x/,
    extraCode: "od(no-raw-storage)",
  },
  {
    id: "trailing-comma-allowed",
    file: "base-malformed/trailing-comma-allowed.ts",
    text: "// oxlint-disable-next-line no-console,\nexport const x = 1;\n",
    expectMessage: /comma|empty/i,
  },
];

const targetsGuard = (directive: string): boolean =>
  /(?:^|[\s,])(?:eslint-comments\/[^\s,]+|(?:[^\s,/]+\/)*no-abusive-eslint-disable)(?:$|[\s,])/.test(
    directive,
  );

interface Diagnostic {
  code?: string;
  message: string;
  severity: string;
  filename?: string;
  labels?: { span: { line: number } }[];
}

let temp = "";
let diagnostics: Diagnostic[] = [];
let exitCode = 0;
let compilerDiagnostics: Diagnostic[] = [];
let suspiciousCodes: string[] = [];
let baseSuspiciousCodes: string[] = [];
let warnRun = { status: 0, codes: [] as string[] };
const bypassRuns = new Map<string, { status: number; diagnostics: Diagnostic[] }>();
const malformedRuns = new Map<string, { status: number; diagnostics: Diagnostic[] }>();
const inFile = (file: string): string[] =>
  diagnostics
    .filter((d) => d.filename === file)
    .map((d) => `${d.labels?.[0]?.span.line ?? 0} ${d.code ?? `${d.severity} ${d.message}`}`)
    .toSorted();

beforeAll(() => {
  // Oxlint resolves `extends` from the real path (macOS: /tmp -> /private/tmp).
  temp = realpathSync(mkdtempSync(path.join(tmpdir(), "od-harness-presets-")));
  const dir = path.join(temp, "fixtures", "consumer");
  mkdirSync(path.join(dir, "studio/src/motion"), { recursive: true });
  mkdirSync(path.join(dir, "studio/src/rule-less"), { recursive: true });
  writeFileSync(path.join(dir, "studio/src/motion/Shell.tsx"), SOURCE);
  for (const [file, text] of Object.entries(RULE_LESS)) {
    writeFileSync(path.join(dir, "studio/src/rule-less", file), text);
  }
  for (const [file] of CJK_FILES) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), CJK);
  }
  for (const [file] of PRODUCT_TOKEN_FILES) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), 'export const product = "motion";\n');
  }
  mkdirSync(path.join(dir, path.dirname(COMPILER_FILE)), { recursive: true });
  writeFileSync(path.join(dir, COMPILER_FILE), COMPILER_SOURCE);
  writeFileSync(path.join(dir, SUSPICIOUS_FILE), SUSPICIOUS_SOURCE);
  mkdirSync(path.join(dir, "studio/src/disable"), { recursive: true });
  for (const c of DISABLE_CASES) writeFileSync(path.join(dir, c.file), c.text);
  mkdirSync(path.join(dir, path.dirname(WARN_FILE)), { recursive: true });
  writeFileSync(path.join(dir, WARN_FILE), WARN_SOURCE);
  for (const c of [...BASE_BYPASS_CASES, ...MALFORMED_RULE_CASES]) {
    mkdirSync(path.dirname(path.join(dir, c.file)), { recursive: true });
    writeFileSync(path.join(dir, c.file), c.text);
  }
  const rel = (p: string): string => path.relative(dir, path.join(root, p));
  // A consumer extending only the base preset (no platform-boundary or product presets).
  const baseConfig = {
    extends: [rel("presets/rules/base.json")],
    jsPlugins: [
      { name: "od", specifier: path.join(root, "src/plugin/index.ts") },
      { name: "eslint-comments", specifier: path.join(root, "src/eslint-comments/index.ts") },
    ],
  };
  writeFileSync(path.join(dir, "base.oxlintrc.json"), JSON.stringify(baseConfig));
  const categories = { suspicious: "error" };
  writeFileSync(
    path.join(dir, "suspicious.oxlintrc.json"),
    JSON.stringify({ plugins: ["react"], categories }),
  );
  writeFileSync(
    path.join(dir, "base-suspicious.oxlintrc.json"),
    JSON.stringify({ ...baseConfig, categories }),
  );
  // The root config does not set options.reportUnusedDisableDirectives: the base rule set does.
  const config = (extra: string[]): string =>
    JSON.stringify({
      extends: [
        ...["base", "platform-boundary", "product"].map((p) => rel(`presets/rules/${p}.json`)),
        ...extra.map(rel),
      ],
      jsPlugins: [
        { name: "od", specifier: path.join(root, "src/plugin/index.ts") },
        { name: "eslint-comments", specifier: path.join(root, "src/eslint-comments/index.ts") },
      ],
      rules: {
        "od/no-product-token": [
          "error",
          { products: ["opengame", "openmotion", "game", "motion"] },
        ],
        "od/no-shell-imports-product": [
          "error",
          { shell: ["studio/src/"], product: ["studio/src/motion/game/"] },
        ],
      },
    });
  writeFileSync(path.join(dir, ".oxlintrc.json"), config([]));
  writeFileSync(
    path.join(dir, "react-compiler.oxlintrc.json"),
    config(["presets/react-compiler.json"]),
  );
  // The root config turns one rule down to a warning and sets no options of its own.
  const warnConfig = JSON.parse(config([])) as { rules: Record<string, unknown> };
  warnConfig.rules["od/no-constant-flag"] = "warn";
  writeFileSync(path.join(dir, "warn.oxlintrc.json"), JSON.stringify(warnConfig));
  const lint = (args: string[]): { stdout: string; status: number } => {
    try {
      const stdout = execFileSync(process.execPath, [OXLINT, "-f", "json", ...args], {
        cwd: dir,
        encoding: "utf8",
      });
      return { stdout, status: 0 };
    } catch (error) {
      return error as { stdout: string; status: number };
    }
  };
  const all = lint(["studio"]);
  exitCode = all.status;
  diagnostics = (JSON.parse(all.stdout) as { diagnostics: Diagnostic[] }).diagnostics;
  const compiler = lint(["-c", "react-compiler.oxlintrc.json", COMPILER_FILE]);
  compilerDiagnostics = (
    JSON.parse(compiler.stdout) as { diagnostics: Diagnostic[] }
  ).diagnostics.filter((d) => d.filename === COMPILER_FILE);
  const lintSuspicious = (configFile: string): string[] => {
    const { stdout } = lint(["-c", configFile, SUSPICIOUS_FILE]);
    return (JSON.parse(stdout) as { diagnostics: Diagnostic[] }).diagnostics
      .filter((d) => d.filename === SUSPICIOUS_FILE)
      .map((d) => d.code ?? "")
      .filter((code) => SUSPICIOUS_CODES.includes(code))
      .toSorted();
  };
  suspiciousCodes = lintSuspicious("suspicious.oxlintrc.json");
  baseSuspiciousCodes = lintSuspicious("base-suspicious.oxlintrc.json");
  const warn = lint(["-c", "warn.oxlintrc.json", WARN_FILE]);
  warnRun = {
    status: warn.status,
    codes: (JSON.parse(warn.stdout) as { diagnostics: Diagnostic[] }).diagnostics.map(
      (d) => `${d.severity} ${d.code ?? d.message}`,
    ),
  };
  for (const c of BASE_BYPASS_CASES) {
    const res = lint(["-c", "base.oxlintrc.json", c.file]);
    bypassRuns.set(c.id, {
      status: res.status,
      diagnostics: (JSON.parse(res.stdout) as { diagnostics: Diagnostic[] }).diagnostics,
    });
  }
  for (const c of MALFORMED_RULE_CASES) {
    const res = lint(["-c", "base.oxlintrc.json", c.file]);
    malformedRuns.set(c.id, {
      status: res.status,
      diagnostics: (JSON.parse(res.stdout) as { diagnostics: Diagnostic[] }).diagnostics,
    });
  }
}, 60_000);

afterAll(() => {
  if (temp) rmSync(temp, { recursive: true, force: true });
});

const shell = (): string[] => inFile("studio/src/motion/Shell.tsx");

describe("presets under Oxlint", () => {
  it("fails the run", () => {
    expect(exitCode).toBe(1);
  });

  it("rejects inline disables of od/* and rules-of-hooks in both comment styles", () => {
    expect(shell()).toContain("3 eslint-comments(no-restricted-disable)");
    expect(shell()).toContain("5 eslint-comments(no-restricted-disable)");
    expect(shell()).toContain("8 eslint-comments(no-restricted-disable)");
  });

  it("runs od rules, including the configured boundary", () => {
    expect(shell()).toContain("2 od(no-shell-imports-product)");
  });

  it("runs React hooks rules and native correctness rules", () => {
    expect(shell()).toContain("10 react-hooks(rules-of-hooks)");
    expect(shell()).toContain("13 eslint(no-debugger)");
  });

  it("allows regular expressions that match control characters", () => {
    expect(shell()).not.toContain("16 eslint(no-control-regex)");
  });

  it("reports unused disable directives as errors without the root config asking for it", () => {
    expect(shell()).toContainEqual(
      expect.stringMatching(/^14 error Unused eslint-disable directive/),
    );
  });
});

describe("od/no-cjk-literal in tests and fixtures", () => {
  it.each(CJK_FILES)("%s reported: %s", (file, reported) => {
    expect(inFile(file)).toEqual(reported ? ["1 od(no-cjk-literal)"] : []);
  });
});

describe("od/no-product-token in a consumer checked out under fixtures", () => {
  it.each(PRODUCT_TOKEN_FILES)("%s reported with root products options: %s", (file, reported) => {
    expect(inFile(file)).toEqual(reported ? ["1 od(no-product-token)"] : []);
  });
});

// Rejected twice: by the eslint-comments guard and by Oxlint's native no-abusive-eslint-disable,
// which still works if the JS plugins fail to load.
const rejectedTwice = (line: number): string[] => [
  `${line} eslint-comments(no-restricted-disable)`,
  `${line} unicorn(no-abusive-eslint-disable)`,
];

describe("disable comments that name no rule", () => {
  it("never crash a JS plugin (only directives that target a guard throw an unsuppressible error)", () => {
    const guardFiles = new Set(
      DISABLE_CASES.filter((c) => targetsGuard(c.directive)).map((c) => c.file),
    );
    const crashes = diagnostics.filter((d) => ruleOf(d) === PARSE_OR_CONFIG_ERROR);
    expect(crashes.filter((d) => !guardFiles.has(d.filename ?? ""))).toEqual([]);
  });

  it.each([
    ["block.ts", [...rejectedTwice(1), "4 od(no-raw-storage)"]],
    ["whole-file.ts", rejectedTwice(1)],
    ["next-line.ts", [...rejectedTwice(1), "3 od(no-raw-storage)"]],
    ["same-line.ts", [...rejectedTwice(1), "2 od(no-raw-storage)"]],
    ["oxlint-block.ts", [...rejectedTwice(1), "4 od(no-raw-storage)"]],
    ["oxlint-next-line.ts", [...rejectedTwice(2), "4 od(no-raw-storage)"]],
    ["indented.ts", rejectedTwice(2)],
  ])(
    "%s: rejected on the comment's line; od/* still runs on the rest of the file",
    (file, want) => {
      expect(inFile(`studio/src/rule-less/${file}`)).toEqual(want);
    },
  );

  it("explains which rules may not be disabled", () => {
    const report = diagnostics.find(
      (d) =>
        d.filename === "studio/src/rule-less/block.ts" &&
        d.code === "eslint-comments(no-restricted-disable)",
    );
    expect(report?.message).toBe(
      "Disabling 'od/*,eslint-comments/*,rules-of-hooks,no-abusive-eslint-disable' is not allowed.",
    );
  });
});

describe("protected rules cannot be disabled inline under any name", () => {
  it("the cases cover every od rule, rules-of-hooks and both guards", () => {
    const rules = new Set(DISABLE_CASES.map((c) => c.rule));
    expect(rules.size).toBe(16);
    expect(DISABLE_CASES).toHaveLength(16 * 3 * 2);
  });

  it.each(DISABLE_CASES.map((c) => [c.directive, c.rule, c] as const))(
    "%s (%s): guard-targeting directives fail with an unsuppressible error; others are rejected or ineffective",
    (_directive, _rule, c) => {
      const fileDiags = diagnostics.filter((d) => d.filename === c.file);
      if (targetsGuard(c.directive)) {
        const unsuppressible = fileDiags.find((d) => ruleOf(d) === PARSE_OR_CONFIG_ERROR);
        expect(unsuppressible?.message ?? "").toMatch(/od-harness:/);
        return;
      }
      const found = inFile(c.file);
      const rejected = found.includes(`${c.directiveLine} eslint-comments(no-restricted-disable)`);
      expect(rejected || found.includes(c.hidden), found.join(", ")).toBe(true);
    },
  );
});

describe("base-only preset blocks inline-disable bypasses", () => {
  it.each(BASE_BYPASS_CASES.map((c) => [c.id, c] as const))(
    "%s: exits non-zero and reports the violation or an unsuppressible guard error",
    (_id, c) => {
      const run = bypassRuns.get(c.id);
      expect(run?.status).not.toBe(0);
      const diags = run?.diagnostics ?? [];
      const violation = diags.some(
        (d) => d.code === c.targetCode && (d.labels?.[0]?.span.line ?? 0) === c.targetLine,
      );
      const unsuppressible = diags.find((d) => ruleOf(d) === PARSE_OR_CONFIG_ERROR);
      const restricted = diags.find((d) => d.code === "eslint-comments(no-restricted-disable)");
      expect(violation || unsuppressible !== undefined || restricted !== undefined).toBe(true);
      if (unsuppressible) {
        expect(unsuppressible.message).toMatch(c.expectMessage);
        expect(unsuppressible.message).toMatch(/:\d+:/);
        expect(unsuppressible.message).toMatch(/Remove|replace/i);
      } else if (restricted) {
        expect(restricted.message).toMatch(c.expectMessage);
      }
    },
  );
});

describe("base-only preset reports malformed rule names without crashing", () => {
  it.each(MALFORMED_RULE_CASES.map((c) => [c.id, c] as const))(
    "%s: exits non-zero with a clear diagnostic and no JS plugin crash",
    (_id, c) => {
      const run = malformedRuns.get(c.id);
      expect(run?.status).not.toBe(0);
      const diags = run?.diagnostics ?? [];
      expect(diags.filter((d) => ruleOf(d) === PARSE_OR_CONFIG_ERROR)).toEqual([]);
      const restricted = diags.filter((d) => d.code === "eslint-comments(no-restricted-disable)");
      expect(restricted.length).toBeGreaterThan(0);
      expect(restricted.some((d) => c.expectMessage.test(d.message))).toBe(true);
      if (c.extraCode) {
        expect(diags.some((d) => d.code === c.extraCode)).toBe(true);
      }
    },
  );
});

describe("warnings", () => {
  it("fail the run: the base preset sets denyWarnings, the root config does not", () => {
    expect(warnRun.codes).toEqual(["warning od(no-constant-flag)"]);
    expect(warnRun.status).toBe(1);
  });
});

describe("React Compiler rules", () => {
  it("base, platform-boundary and product report none of them", () => {
    const codes = inFile(COMPILER_FILE).map((line) => line.split(" ").slice(1).join(" "));
    for (const code of COMPILER_CODES) expect(codes, code).not.toContain(code);
  });

  it.each(COMPILER_CODES)(
    "the react-compiler preset, extended after base, reports %s as an error",
    (code) => {
      expect(compilerDiagnostics).toContainEqual(
        expect.objectContaining({ code, severity: "error" }),
      );
    },
  );

  it("suspicious reports all four React Compiler rules without base", () => {
    expect(suspiciousCodes).toEqual(SUSPICIOUS_CODES);
  });

  it("base keeps only capitalized-calls active when the consumer enables suspicious", () => {
    expect(baseSuspiciousCodes).toEqual(["react(capitalized-calls)"]);
  });
});
