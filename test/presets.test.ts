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

  it.each([
    ["block.ts", ["1 eslint-comments(no-restricted-disable)", "4 od(no-raw-storage)"]],
    ["whole-file.ts", ["1 eslint-comments(no-restricted-disable)"]],
    ["next-line.ts", ["1 eslint-comments(no-restricted-disable)", "3 od(no-raw-storage)"]],
    ["same-line.ts", ["1 eslint-comments(no-restricted-disable)", "2 od(no-raw-storage)"]],
    ["oxlint-block.ts", ["1 eslint-comments(no-restricted-disable)", "4 od(no-raw-storage)"]],
    ["oxlint-next-line.ts", ["2 eslint-comments(no-restricted-disable)", "4 od(no-raw-storage)"]],
    ["indented.ts", ["2 eslint-comments(no-restricted-disable)"]],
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
      "Disabling 'od/*,react/rules-of-hooks,react-hooks/rules-of-hooks' is not allowed.",
    );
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
