import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Diagnostic, ruleOf } from "../scripts/lib/oxlint-diagnostics.ts";
import type { OxlintConfig } from "../src/config.ts";

const require = createRequire(import.meta.url);
const oxlint = path.join(path.dirname(require.resolve("oxlint/package.json")), "bin/oxlint");
const root = path.resolve(import.meta.dirname, "..");
const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "od-product-options-")));
beforeAll(() => {
  execFileSync("git", ["init", "-q"], { cwd: dir });
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function lint(
  files: Record<string, string>,
  presets: string[] = [],
  overrides: OxlintConfig["overrides"] = [],
  rules?: OxlintConfig["rules"],
) {
  const config = {
    extends: ["rules/base", ...presets].map((name) =>
      path.relative(dir, path.join(root, "presets", name + ".json")),
    ),
    jsPlugins: [
      { name: "od", specifier: path.join(root, "src/plugin/index.ts") },
      { name: "eslint-comments", specifier: path.join(root, "src/eslint-comments/index.ts") },
    ],
    overrides,
    rules,
  };
  writeFileSync(path.join(dir, ".oxlintrc.json"), JSON.stringify(config));
  for (const [file, source] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), source);
  }
  const result = spawnSync(
    process.execPath,
    [oxlint, "--disable-nested-config", "-f", "json", ...Object.keys(files)],
    { cwd: dir, encoding: "utf8" },
  );
  expect(result.stderr).toBe("");
  const output = JSON.parse(result.stdout) as {
    diagnostics: Diagnostic[];
    number_of_files: number;
  };
  expect(output.number_of_files).toBe(Object.keys(files).length);
  return {
    ...(rules
      ? {
          registries: output.diagnostics
            .filter((d) => ruleOf(d) === "od/no-process-env")
            .map((d) => d.message),
        }
      : {}),
    status: result.status,
    hits: output.diagnostics
      .map((d) => `${d.filename}:${d.labels?.[0]?.span.line} ${ruleOf(d)}`)
      .toSorted(),
  };
}

const protocolHits = (file: string) => [
  file + ":1 od/no-api-path-literal",
  file + ":1 od/no-raw-fetch",
];

it("limits direct protocol checks to tests and keeps application requests visible", () => {
  const request = 'fetch("/api/projects");';
  const tests = {
    "tests/project-schema.test.ts": request,
    "web/tests/tracert-tracking.ts": request,
    "desktop/scripts/build.test.mjs": request,
  };
  expect(lint(tests)).toEqual({
    status: 1,
    hits: Object.keys(tests).toSorted().flatMap(protocolHits),
  });
  expect(lint(tests, ["test-http"])).toEqual({ status: 0, hits: [] });
  expect(
    lint(
      {
        ...tests,
        "web/src/client.ts": request,
        "tests/env.ts": "export const port = process.env.PORT;",
      },
      ["test-http", "node-runtime"],
    ),
  ).toEqual({
    status: 1,
    hits: ["tests/env.ts:1 od/no-process-env", ...protocolHits("web/src/client.ts")],
  });
});

it("keeps business variables visible in launchers and checks all reads elsewhere", () => {
  const sidecar =
    "const env = {...process.env}; spawn(bin, args, {env});\nexport const port = process.env.OPENTV_PORT;";
  const files = {
    "desktop/src/sidecar.ts": sidecar,
    "desktop/src/updates.ts":
      "import {promisify} from 'node:util'; export async function signed() { try { await promisify(execFile)('codesign'); return true; } catch { return false; } }",
    "web/src/main.ts": "export function start(env = process.env) { return env; }",
  };
  const retained = [
    "desktop/src/sidecar.ts:2 od/no-process-env",
    "web/src/main.ts:1 od/no-process-env",
  ];
  expect(lint(files)).toEqual({
    status: 1,
    hits: [
      ...retained,
      "desktop/src/sidecar.ts:1 od/no-process-env",
      "desktop/src/updates.ts:1 od/no-swallowed-catch",
    ].toSorted(),
  });
  expect(lint(files, ["node-runtime", "test-http"])).toEqual({ status: 1, hits: retained });
});

const copyHits = (location: string) => [
  location + " od/no-cjk-literal",
  location + " od/no-locale-branch",
];

it("can scope copy checks by path and field without losing UI labels", () => {
  const file = "web/src/components/settings/SettingsCenter.tsx";
  const data = "export const item = {keywords: isZh ? '本地' : 'local'};";
  const files = {
    "shared/material-presets.ts": data,
    [file]: data + "\nexport const label = isZh ? '设置' : 'Settings';",
  };
  expect(lint(files)).toEqual({
    status: 1,
    hits: [
      ...copyHits("shared/material-presets.ts:1"),
      ...copyHits(file + ":1"),
      ...copyHits(file + ":2"),
    ],
  });
  expect(
    lint(
      files,
      [],
      [
        {
          files: ["shared/material-presets.ts"],
          rules: { "od/no-cjk-literal": "off", "od/no-locale-branch": "off" },
        },
        {
          files: [file],
          rules: {
            "od/no-cjk-literal": ["error", { ignoreFields: ["keywords"] }],
            "od/no-locale-branch": ["error", { ignoreFields: ["keywords"] }],
          },
        },
      ],
    ),
  ).toEqual({ status: 1, hits: copyHits(file + ":2") });
});

function check(cwd = dir) {
  return spawnSync(process.execPath, [path.join(root, "src/cli/index.ts"), "config-check"], {
    cwd,
    encoding: "utf8",
  });
}

const exemptions: OxlintConfig["overrides"] = [
  { files: ["shared/env.ts"], rules: { "od/no-process-env": "off" } },
  { files: ["scripts/build.ts"], rules: { "od/no-swallowed-catch": "off" } },
];

it.each([false, true])(
  "checks launcher options past file exemptions (strict cleanup: %s)",
  (strict) => {
    const read = "export const p = process.env.PORT;";
    const close = "try { stream.close(); } catch {}";
    const rules: OxlintConfig["rules"] = {
      "od/no-process-env": ["error", { registry: "shared/env.ts" }],
    };
    if (strict) rules["od/no-swallowed-catch"] = ["error", { cleanupCallees: [] }];
    const result = lint(
      {
        "shared/env.ts": read,
        "electron/main.ts": strict ? read + "\n" + close : read,
        ...(strict ? { "scripts/build.ts": close } : {}),
      },
      ["node-runtime"],
      strict ? exemptions : exemptions.slice(0, 1),
      rules,
    );
    expect(result.hits).toEqual(["electron/main.ts:1 od/no-process-env"]);
    expect(result.registries?.[0]).not.toContain("shared/env.ts");
    const conflict = check();
    expect(conflict.status, conflict.stderr).toBe(1);
    expect(conflict.stderr).toContain("od/no-process-env replaces root registry");
    expect(conflict.stderr).toContain(
      " See https://github.com/nexu-io/od-harness/blob/main/docs/rules/no-swallowed-catch.md#combining-launcher-options.",
    );
    expect(conflict.stderr.includes("od/no-swallowed-catch replaces root cleanupCallees")).toBe(
      strict,
    );
  },
);

it("resolves later overrides separately for each launcher and skips uncertain coverage", () => {
  const rules: OxlintConfig["rules"] = {
    "od/no-swallowed-catch": ["error", { cleanupCallees: [] }],
  };
  const files = { "launchers/start.ts": "try { stream.close(); } catch {}" };
  const off = { "od/no-swallowed-catch": "off" } as const;
  lint(
    files,
    ["node-runtime"],
    [
      { files: ["**/electron/**", "shared/env.ts"], rules: off },
      { files: ["desktop/**/*", "e2e/*.ts"], rules: off },
    ],
    rules,
  );
  const conflict = check();
  expect(conflict.status, conflict.stderr).toBe(1);
  expect(conflict.stderr).toContain("replaces root cleanupCallees for **/launchers/**.");
  lint(files, ["node-runtime"], [{ files: ["**/*"], rules: off }], rules);
  expect(check().status).toBe(0);
});

it("diagnoses replaced launcher options and preserves strict cleanup and registry in the documented override", () => {
  const dirs = ["desktop/src", "electron", "launchers", "desktop/main", "src"];
  const files = Object.fromEntries(
    dirs.map((folder) => [
      folder + "/example.ts",
      "export const port = process.env.PORT;\ntry { customCleanup() } catch {}\ntry { stream.close() } catch {}",
    ]),
  );
  const rules: OxlintConfig["rules"] = {
    "od/no-process-env": ["error", { registry: "shared/env.ts" }],
    "od/no-swallowed-catch": ["error", { cleanupCallees: [] }],
  };
  const before = lint(files, ["node-runtime"], [], rules);
  expect(before.hits).not.toContain("electron/example.ts:3 od/no-swallowed-catch");
  const conflict = check();
  expect(conflict.status, conflict.stderr).toBe(1);
  expect(conflict.stderr).toContain("cleanupCallees");
  expect(conflict.stderr).toContain("registry");

  const page = readFileSync(path.join(root, "docs/rules/no-swallowed-catch.md"), "utf8");
  const merged = JSON.parse(
    page.split("## Combining launcher options")[1]!.split("```json")[1]!.split("```")[0]!.trim(),
  );
  const after = lint(files, ["node-runtime"], [merged, ...exemptions], rules);
  expect(after.hits).toEqual(
    dirs
      .flatMap((d) => [
        d + "/example.ts:1 od/no-process-env",
        d + "/example.ts:2 od/no-swallowed-catch",
        d + "/example.ts:3 od/no-swallowed-catch",
      ])
      .toSorted(),
  );
  expect(after.registries).toEqual(Array(5).fill(expect.stringContaining("shared/env.ts")));
  expect(check().status).toBe(0);
  merged.rules["od/no-swallowed-catch"][1].cleanupCallees = ["customCleanup"];
  rules["od/no-swallowed-catch"] = ["error", { cleanupCallees: ["customCleanup"] }];
  expect(lint(files, ["node-runtime"], [merged], rules).hits).toEqual(
    after.hits.filter((hit) => !hit.includes(":2 ")),
  );
  expect(check().status).toBe(0);
  lint(files, ["node-runtime"], [], {});
  expect(check().status).toBe(0);
});

it("restricts launcher fallback receivers by default and permits a later opt-out", () => {
  const files = {
    "electron/port.ts":
      "const cfg = {}; const env = cfg.env ?? process.env; export const port = env.PORT;",
    "electron/call.ts": "const env = getConfig().env ?? process.env; export const port = env.PORT;",
    "electron/param.ts":
      "export function run(options = {}) { const env = options.env ?? process.env; return env.PORT; }",
  };
  expect(lint(files, ["node-runtime"]).hits).toEqual([
    "electron/call.ts:1 od/no-process-env",
    "electron/port.ts:1 od/no-process-env",
  ]);
  const legacy = lint(
    files,
    ["node-runtime"],
    [
      {
        files: ["**/electron/**"],
        rules: {
          "od/no-process-env": [
            "error",
            { allowLauncherEnv: true, requireLauncherEnvParameter: false },
          ],
        },
      },
    ],
  );
  expect(legacy.hits).toEqual([]);
});

it("reads the root configuration when run from a subdirectory", () => {
  lint({ "electron/main.ts": "export const p = process.env.PORT;" }, ["node-runtime"], [], {
    "od/no-process-env": ["error", { registry: "shared/env.ts" }],
  });
  const nested = check(path.join(dir, "electron"));
  expect(nested.status, nested.stderr).toBe(1);
  expect(nested.stderr).toContain("od/no-process-env replaces root registry");
});

it.each([true, false])(
  "notes a launcher override that sets requireLauncherEnvParameter: %s without allowLauncherEnv",
  (value) => {
    const files = { "electron/main.ts": "export const p = process.env.PORT;" };
    const strictOnly = {
      files: ["**/desktop/src/**", "**/electron/**", "**/launchers/**"],
      rules: { "od/no-process-env": ["error", { requireLauncherEnvParameter: value }] },
    } satisfies NonNullable<OxlintConfig["overrides"]>[number];
    const registry: OxlintConfig["rules"] = {
      "od/no-process-env": ["error", { registry: "shared/env.ts" }],
    };
    const notice = `od-harness config-check: note: .oxlintrc.json: od/no-process-env for **/desktop/src/**, **/electron/**, **/launchers/** sets requireLauncherEnvParameter: ${value} without allowLauncherEnv, so it has no effect and the override drops allowLauncherEnv`;
    lint(files, ["node-runtime"], [strictOnly], registry);
    const withRegistry = check();
    expect(withRegistry.status, withRegistry.stderr).toBe(0);
    expect(withRegistry.stdout).toContain(notice + " and the root registry.");
    expect(withRegistry.stdout).toContain("Include allowLauncherEnv: true and registry");
    expect(withRegistry.stdout).toContain(
      "https://github.com/nexu-io/od-harness/blob/main/docs/rules/no-process-env.md#require-a-launcher-parameter",
    );
    lint(files, ["node-runtime"], [strictOnly]);
    const withoutRegistry = check();
    expect(withoutRegistry.status, withoutRegistry.stderr).toBe(0);
    expect(withoutRegistry.stdout).toContain(notice + ". Include allowLauncherEnv: true in");
    const both = {
      ...strictOnly,
      rules: {
        "od/no-process-env": [
          "error",
          { allowLauncherEnv: true, requireLauncherEnvParameter: true, registry: "shared/env.ts" },
        ],
      },
    } satisfies NonNullable<OxlintConfig["overrides"]>[number];
    lint(files, ["node-runtime"], [both], registry);
    expect(check().stdout).not.toContain("note:");
  },
);
