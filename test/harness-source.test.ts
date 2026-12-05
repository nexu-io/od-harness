import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { stringify } from "yaml";

const script = path.resolve(import.meta.dirname, "../scripts/check-harness-source.ts");
const harness = "@opendesignai/harness";
const pinned = "0.3.0-alpha.0";
const registry = `https://registry.npmjs.org/${harness}/-/`;
const integrity = "sha512-dGVzdA==";

function check(
  manifest: Record<string, unknown>,
  files: Record<string, string> = { "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" },
) {
  const cwd = mkdtempSync(path.join(tmpdir(), "od-harness-source-"));
  try {
    writeFileSync(path.join(cwd, "package.json"), JSON.stringify(manifest));
    for (const [file, contents] of Object.entries(files)) {
      writeFileSync(path.join(cwd, file), contents);
    }
    return spawnSync(process.execPath, [script], { cwd, encoding: "utf8" });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function expectRejected(result: ReturnType<typeof check>, file: string) {
  const output = result.stdout + result.stderr;
  expect(result.status, output).toBe(1);
  expect(output).toContain("::error");
  expect(output).toContain(harness);
  expect(output).toContain(file);
}

function pnpmLock(resolution: Record<string, unknown>, version = pinned) {
  return stringify({
    lockfileVersion: "9.0",
    packages: { [`${harness}@${version}`]: { resolution } },
  });
}

function npmLock(entry: Record<string, unknown>, name = harness) {
  return JSON.stringify({ lockfileVersion: 3, packages: { [`node_modules/${name}`]: entry } });
}

function overrideManifest(version: string) {
  return {
    pnpm: { overrides: { [`parent>${harness}@^0`]: version } },
    overrides: { parent: { [`${harness}@^0`]: { ".": version, other: "^1" } } },
    resolutions: { [`**/${harness}`]: version },
  };
}

function workspaceOverrides(spec: string) {
  return {
    "pnpm-lock.yaml": pnpmLock({ integrity }),
    "pnpm-workspace.yaml": stringify({ overrides: { [harness]: spec } }),
  };
}

function npmV1AliasLock(resolved: string) {
  return JSON.stringify({
    lockfileVersion: 1,
    dependencies: {
      parent: {
        dependencies: { alias: { version: `npm:${harness}@${pinned}`, resolved, integrity } },
      },
    },
  });
}

it.each(["dependencies", "devDependencies", "optionalDependencies", "overrides", "resolutions"])(
  "requires an exact registry pin in package.json %s",
  (section) => {
    const files = { "pnpm-lock.yaml": pnpmLock({ integrity }) };
    expect(check({ [section]: { [harness]: pinned } }, files).status).toBe(0);
    expectRejected(check({ [section]: { [harness]: `^${pinned}` } }, files), "package.json");
  },
);

it("checks pnpm.overrides, qualified selectors, nested overrides and Yarn glob resolutions", () => {
  expect(check(overrideManifest(pinned)).status).toBe(0);
  for (const [section, value] of Object.entries(
    overrideManifest("git+https://example.test/repo"),
  )) {
    expectRejected(check({ [section]: value }), "package.json");
  }
});

it.each([
  "file:../harness",
  "link:../harness",
  "portal:../harness",
  "workspace:*",
  "git+https://example.test/repo",
  "git:example.test/repo",
  "github:example/repo",
  "http://example.test/harness.tgz",
  "https://registry.npmjs.org/@opendesignai/harness/-/harness-0.3.0-alpha.0.tgz",
  "latest",
  "0.3.x",
])("rejects %s as a harness spec and allows it for an unrelated package", (spec) => {
  expectRejected(check({ devDependencies: { [harness]: spec } }), "package.json");
  expectRejected(
    check({ optionalDependencies: { alias: `npm:${harness}@${spec}` } }),
    "package.json",
  );
  expect(check({ devDependencies: { other: spec } }).status).toBe(0);
});

it("accepts an npm alias pinned to the registry", () => {
  expect(
    check(
      { dependencies: { alias: `npm:${harness}@${pinned}` } },
      { "pnpm-lock.yaml": pnpmLock({ integrity }) },
    ).status,
  ).toBe(0);
  expectRejected(
    check({ dependencies: { [harness]: `npm:another-package@${pinned}` } }),
    "package.json",
  );
});

it.each(["", "tools"])("checks pnpm catalog:%s pins and aliases", (name) => {
  const manifest = { devDependencies: { [harness]: `catalog:${name}`, alias: `catalog:${name}` } };
  const files = (version: string) => {
    const catalog = { [harness]: version, alias: `npm:${harness}@${version}` };
    return {
      "pnpm-lock.yaml": pnpmLock({ integrity }),
      "pnpm-workspace.yaml": stringify(name ? { catalogs: { [name]: catalog } } : { catalog }),
    };
  };
  expect(check(manifest, files(pinned)).status).toBe(0);
  expectRejected(check(manifest, files("^0.3.0")), "pnpm-workspace.yaml");
  expectRejected(check(manifest), "pnpm-workspace.yaml");
  expectRejected(
    check({ devDependencies: { alias: `catalog:${name}` } }, files("file:../harness")),
    "pnpm-workspace.yaml",
  );
});

it("checks overrides stored in pnpm-workspace.yaml", () => {
  expect(check({}, workspaceOverrides(pinned)).status).toBe(0);
  expectRejected(check({}, workspaceOverrides("github:example/repo")), "pnpm-workspace.yaml");
});

it("accepts the od-platform ed94b40 dependency and pnpm lockfile form", () => {
  const version = "0.1.0-alpha.0";
  const lock = `lockfileVersion: '9.0'
importers:
  .:
    devDependencies:
      '${harness}':
        specifier: ${version}
        version: ${version}(eslint@10.16.0(jiti@2.7.0))(oxlint@1.96.0)
packages:
  '${harness}@${version}':
    resolution: {integrity: ${integrity}}
snapshots:
  '${harness}@${version}(eslint@10.16.0(jiti@2.7.0))(oxlint@1.96.0)': {}
`;
  const bootstrap = "---\nlockfileVersion: '9.0'\nimporters:\n  .:\n    configDependencies: {}\n";
  const manifest = { devDependencies: { [harness]: version } };
  const multiDocumentLock = `${bootstrap}---\n${lock}`;
  expect(check(manifest, { "pnpm-lock.yaml": multiDocumentLock }).status).toBe(0);
  expectRejected(
    check(manifest, { "pnpm-lock.yaml": multiDocumentLock.replace("integrity:", "tarball:") }),
    "pnpm-lock.yaml",
  );
});

it.each(["integrity", "tarball", "directory", "repo"])(
  "checks pnpm resolution field %s",
  (field) => {
    const resolution = field === "integrity" ? {} : { integrity, [field]: "unexpected" };
    expectRejected(check({}, { "pnpm-lock.yaml": pnpmLock(resolution) }), "pnpm-lock.yaml");
  },
);

it("checks that a pnpm workspace importer resolves its harness alias to a registry pin", () => {
  const files = {
    "pnpm-lock.yaml": stringify({
      lockfileVersion: "9.0",
      importers: {
        "apps/example": {
          dependencies: {
            alias: { specifier: `npm:${harness}@${pinned}`, version: "file:../evil" },
          },
        },
      },
      packages: { [`${harness}@${pinned}`]: { resolution: { integrity } } },
    }),
  };
  expectRejected(check({}, files), "pnpm-lock.yaml");
});

it("accepts the openmotion fccf63e99 dependency and npm lockfile form", () => {
  const version = "0.2.0-alpha.0";
  const entry = { version, resolved: `${registry}harness-${version}.tgz`, integrity, dev: true };
  expect(
    check({ devDependencies: { [harness]: version } }, { "package-lock.json": npmLock(entry) })
      .status,
  ).toBe(0);
});

it.each([
  { resolved: `https://example.test/${harness}/-/harness.tgz`, integrity },
  { resolved: `${registry}harness.tgz` },
  { resolved: "git+https://example.test/repo", integrity },
  { resolved: "file:../harness", integrity, link: true },
])("rejects an npm lockfile resolution %j", (entry) => {
  expectRejected(check({}, { "package-lock.json": npmLock(entry) }), "package-lock.json");
});

it("recognizes an npm lockfile v3 alias by its installed name and by its declaration", () => {
  const version = pinned;
  const manifest = { dependencies: { alias: `npm:${harness}@${version}` } };
  const entry = { name: harness, version, resolved: `${registry}harness.tgz`, integrity };
  expect(check({}, { "package-lock.json": npmLock(entry, "alias") }).status).toBe(0);
  expectRejected(
    check(manifest, { "package-lock.json": npmLock({ resolved: "file:../harness" }, "alias") }),
    "package-lock.json",
  );
});

it("checks the installed alias in an npm lockfile v1 dependency tree", () => {
  expect(check({}, { "package-lock.json": npmV1AliasLock(`${registry}harness.tgz`) }).status).toBe(
    0,
  );
  expectRejected(
    check({}, { "package-lock.json": npmV1AliasLock("file:../harness") }),
    "package-lock.json",
  );
});

it("checks both lockfiles when present and ignores unrelated resolutions", () => {
  const pnpm =
    "lockfileVersion: '9.0'\npackages:\n  other@file:../other:\n    resolution: {directory: ../other}\n";
  expect(check({}, { "pnpm-lock.yaml": pnpm }).status).toBe(0);
  expectRejected(
    check({}, { "pnpm-lock.yaml": pnpm, "package-lock.json": npmLock({}) }),
    "package-lock.json",
  );
});
