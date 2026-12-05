import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import preset from "../presets/type-aware.json" with { type: "json" };
import { type Diagnostic, ruleOf } from "../scripts/lib/oxlint-diagnostics.ts";
import { childEnv } from "../src/cli/child-env.ts";

const require = createRequire(import.meta.url);
const OXLINT = path.join(path.dirname(require.resolve("oxlint/package.json")), "bin/oxlint");
const root = path.resolve(import.meta.dirname, "..");
const enabled = [
  "typescript/await-thenable",
  "typescript/no-floating-promises",
  "typescript/no-misused-promises",
];

let dir: string;

function oxlint(...args: string[]) {
  // Let Oxlint discover the installed backend from the fixture's node_modules.
  const env = childEnv({});
  delete env.OXLINT_TSGOLINT_PATH;
  return spawnSync(process.execPath, [OXLINT, ...args], {
    cwd: dir,
    env,
    encoding: "utf8",
  });
}

beforeAll(() => {
  // Oxlint resolves extends from the real path (macOS: /tmp -> /private/tmp).
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), "od-harness-type-aware-")));
  symlinkSync(path.join(root, "node_modules"), path.join(dir, "node_modules"), "junction");
  writeFileSync(
    path.join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { target: "ES2024", strict: true, types: [] },
      files: ["promises.ts"],
    }),
  );
  writeFileSync(
    path.join(dir, "promises.ts"),
    `export async function probe(task: Promise<boolean>, value: number): Promise<void> {
  Promise.resolve(1);
  if (task) {
    await value;
  }
}
`,
  );
  const rel = (file: string): string => path.relative(dir, path.join(root, file));
  const base = {
    extends: [rel("presets/rules/base.json")],
    jsPlugins: [
      { name: "od", specifier: path.join(root, "src/plugin/index.ts") },
      { name: "eslint-comments", specifier: path.join(root, "src/eslint-comments/index.ts") },
    ],
  };
  writeFileSync(path.join(dir, "base.oxlintrc.json"), JSON.stringify(base));
  const optIn = {
    ...base,
    extends: [...base.extends, rel("presets/type-aware.json")],
  };
  writeFileSync(path.join(dir, ".oxlintrc.json"), JSON.stringify(optIn));
  writeFileSync(
    path.join(dir, "suspicious.oxlintrc.json"),
    JSON.stringify({ ...optIn, categories: { suspicious: "error" } }),
  );
});

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("type-aware preset under Oxlint", () => {
  it("sets three rules to error and explicitly disables every other type-aware rule", () => {
    const metadata = oxlint("--rules", "--format", "json");
    expect(metadata.status, metadata.stderr).toBe(0);
    const rules = JSON.parse(metadata.stdout) as {
      scope: string;
      value: string;
      type_aware: boolean;
    }[];
    const names = rules.filter((r) => r.type_aware).map((r) => `${r.scope}/${r.value}`);
    expect(names).toHaveLength(62);
    expect(names).toEqual(expect.arrayContaining(enabled));
    expect(preset.rules).toEqual(
      Object.fromEntries(names.map((name) => [name, enabled.includes(name) ? "error" : "off"])),
    );

    const printed = oxlint("--print-config");
    expect(printed.status, printed.stderr || printed.stdout).toBe(0);
    const config = JSON.parse(printed.stdout) as {
      options: { typeAware?: boolean };
      rules: Record<string, unknown>;
    };
    expect(config.options.typeAware).toBe(true);
    expect(Object.fromEntries(names.map((name) => [name, config.rules[name]]))).toEqual(
      Object.fromEntries(names.map((name) => [name, enabled.includes(name) ? "deny" : "allow"])),
    );
  });

  it("keeps the other 59 type-aware rules off with suspicious enabled at the root", () => {
    const printed = oxlint("-c", "suspicious.oxlintrc.json", "--print-config");
    expect(printed.status, printed.stderr || printed.stdout).toBe(0);
    const { rules } = JSON.parse(printed.stdout) as { rules: Record<string, unknown> };
    const disabled = Object.keys(preset.rules).filter((name) => !enabled.includes(name));
    expect(disabled).toHaveLength(59);
    expect(disabled.filter((name) => rules[name] !== "allow")).toEqual([]);
    expect(rules["no-extend-native"]).toBe("deny");
  });

  it("uses the real backend to report all three errors only after opt-in, without a CLI flag", () => {
    const base = oxlint("-c", "base.oxlintrc.json", "promises.ts");
    expect(base.status, base.stderr || base.stdout).toBe(0);

    const lint = oxlint("--format", "json", "promises.ts");
    expect(lint.status, lint.stderr).toBe(1);
    const { diagnostics } = JSON.parse(lint.stdout) as { diagnostics: Diagnostic[] };
    expect(diagnostics.map((d) => `${d.severity} ${ruleOf(d)}`).toSorted()).toEqual(
      enabled.map((name) => `error ${name}`),
    );

    const suppress = oxlint("--suppress-all", "promises.ts");
    expect(suppress.status, suppress.stderr || suppress.stdout).toBe(0);
    const relint = oxlint("promises.ts");
    expect(relint.status, relint.stderr || relint.stdout).toBe(0);
  });
});
