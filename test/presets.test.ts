// The rule presets work under Oxlint: od rules, native correctness rules, React hooks rules and
// the ban on inline disables are all active, and the React Compiler rules only run with the
// react-compiler preset. (scripts/smoke-pack.ts repeats this against the packed tarball, where
// presets/base.json loads dist/plugin.mjs and dist/eslint-comments.mjs.)
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
const COMPILER_CODES = Object.keys(
  (
    JSON.parse(readFileSync(path.join(root, "presets/react-compiler.json"), "utf8")) as {
      rules: Record<string, unknown>;
    }
  ).rules,
).map((id) => id.replace(/^react\/(.+)$/, "react($1)"));

interface Diagnostic {
  code?: string;
  message: string;
  severity: string;
  filename?: string;
  labels?: { span: { line: number } }[];
}

let dir = "";
let diagnostics: Diagnostic[] = [];
let exitCode = 0;
let compilerCodes: string[] = [];
let warnRun = { status: 0, codes: [] as string[] };
const inFile = (file: string): string[] =>
  diagnostics
    .filter((d) => d.filename === file)
    .map((d) => `${d.labels?.[0]?.span.line ?? 0} ${d.code ?? `${d.severity} ${d.message}`}`)
    .sort();

beforeAll(() => {
  // Oxlint resolves `extends` from the real path (macOS: /tmp -> /private/tmp).
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), "od-harness-presets-")));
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
  mkdirSync(path.join(dir, path.dirname(COMPILER_FILE)), { recursive: true });
  writeFileSync(path.join(dir, COMPILER_FILE), COMPILER_SOURCE);
  mkdirSync(path.join(dir, "studio/src/disable"), { recursive: true });
  for (const c of DISABLE_CASES) writeFileSync(path.join(dir, c.file), c.text);
  mkdirSync(path.join(dir, path.dirname(WARN_FILE)), { recursive: true });
  writeFileSync(path.join(dir, WARN_FILE), WARN_SOURCE);
  const rel = (p: string): string => path.relative(dir, path.join(root, p));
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
  compilerCodes = (JSON.parse(compiler.stdout) as { diagnostics: Diagnostic[] }).diagnostics
    .filter((d) => d.filename === COMPILER_FILE)
    .map((d) => d.code ?? "");
  const warn = lint(["-c", "warn.oxlintrc.json", WARN_FILE]);
  warnRun = {
    status: warn.status,
    codes: (JSON.parse(warn.stdout) as { diagnostics: Diagnostic[] }).diagnostics.map(
      (d) => `${d.severity} ${d.code ?? d.message}`,
    ),
  };
}, 60_000);

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("presets under Oxlint", () => {
  const shell = (): string[] => inFile("studio/src/motion/Shell.tsx");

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

describe("disable comments that name no rule", () => {
  it("never crash a JS plugin (crashes surface as diagnostics without a rule code)", () => {
    expect(diagnostics.filter((d) => ruleOf(d) === PARSE_OR_CONFIG_ERROR)).toEqual([]);
  });

  // Rejected twice: by the eslint-comments guard and by Oxlint's native no-abusive-eslint-disable,
  // which still works if the JS plugins fail to load.
  const rejected = (line: number): string[] => [
    `${line} eslint-comments(no-restricted-disable)`,
    `${line} unicorn(no-abusive-eslint-disable)`,
  ];
  it.each([
    ["block.ts", [...rejected(1), "4 od(no-raw-storage)"]],
    ["whole-file.ts", rejected(1)],
    ["next-line.ts", [...rejected(1), "3 od(no-raw-storage)"]],
    ["same-line.ts", [...rejected(1), "2 od(no-raw-storage)"]],
    ["oxlint-block.ts", [...rejected(1), "4 od(no-raw-storage)"]],
    ["oxlint-next-line.ts", [...rejected(2), "4 od(no-raw-storage)"]],
    ["indented.ts", rejected(2)],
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
    expect(rules.size).toBe(15);
    expect(DISABLE_CASES).toHaveLength(15 * 3 * 2);
  });

  it.each(DISABLE_CASES.map((c) => [c.directive, c.rule, c] as const))(
    "%s (%s): the guard rejects the directive or the directive has no effect",
    (_directive, _rule, c) => {
      const found = inFile(c.file);
      const rejected = found.includes(`${c.directiveLine} eslint-comments(no-restricted-disable)`);
      expect(rejected || found.includes(c.hidden), found.join(", ")).toBe(true);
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
  it("the fixture covers every rule of the react-compiler preset", () => {
    expect(COMPILER_CODES).toHaveLength(8);
  });

  it("base, platform-boundary and product report none of them", () => {
    const codes = inFile(COMPILER_FILE).map((line) => line.split(" ").slice(1).join(" "));
    for (const code of COMPILER_CODES) expect(codes, code).not.toContain(code);
  });

  it.each(COMPILER_CODES)("the react-compiler preset, extended after base, reports %s", (code) => {
    expect(compilerCodes).toContain(code);
  });
});
