import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { type Diagnostic, ruleOf } from "../scripts/lib/oxlint-diagnostics.ts";
import type { OxlintConfig } from "../src/config.ts";

const require = createRequire(import.meta.url);
const oxlint = path.join(path.dirname(require.resolve("oxlint/package.json")), "bin/oxlint");
const root = path.resolve(import.meta.dirname, "..");
const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "od-product-options-")));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function lint(
  files: Record<string, string>,
  presets: string[] = [],
  overrides: OxlintConfig["overrides"] = [],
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
