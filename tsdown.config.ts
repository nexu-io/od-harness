import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { type TsdownPlugin, defineConfig } from "tsdown";

// The packages bundled into dist: the eslint-comments plugin the base preset loads, and its two
// dependencies. Bundling it keeps its peer dependency `eslint` out of every repository that installs
// the harness. The build fails if any other package from node_modules would be bundled.
const BUNDLED = [
  "@eslint-community/eslint-plugin-eslint-comments",
  "ignore",
  "escape-string-regexp",
];

const NODE_MODULES = `${path.sep}node_modules${path.sep}`;
const LICENSE_FILE = /^(?:licen[cs]e|copying)(?:[.-].*)?$/i;

/** The directory of the package under node_modules that `id` belongs to, or null. */
function packageDir(id: string): string | null {
  const at = id.lastIndexOf(NODE_MODULES);
  if (at === -1) return null;
  const parts = id.slice(at + NODE_MODULES.length).split(path.sep);
  const name = parts[0]?.startsWith("@") ? parts.slice(0, 2) : parts.slice(0, 1);
  return path.join(id.slice(0, at + NODE_MODULES.length), ...name);
}

/** Writes the license of every bundled package into dist/THIRD-PARTY-LICENSES.md. */
const thirdPartyLicenses: TsdownPlugin = {
  name: "od-harness:third-party-licenses",
  generateBundle() {
    const notices = new Map<string, string>();
    for (const id of this.getModuleIds()) {
      const dir = packageDir(id);
      if (dir === null) continue;
      const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as {
        name: string;
        version: string;
        license?: string;
      };
      const key = `${pkg.name}@${pkg.version}`;
      if (notices.has(key)) continue;
      const file = readdirSync(dir).find((name) => LICENSE_FILE.test(name));
      if (file === undefined) this.error(`${key} is bundled into dist but has no license file`);
      const text = readFileSync(path.join(dir, file), "utf8").trim();
      notices.set(key, `## ${key} (${pkg.license ?? "see below"})\n\n${text}\n`);
    }
    if (notices.size === 0) return;
    const sections = [...notices]
      .toSorted(([a], [b]) => a.localeCompare(b))
      .map(([, text]) => text);
    this.emitFile({
      type: "asset",
      fileName: "THIRD-PARTY-LICENSES.md",
      source: `# Third-party licenses\n\nPackages bundled into dist/ by the build.\n\n${sections.join("\n")}`,
    });
  },
};

const shared = {
  format: "esm",
  platform: "node",
  target: "node22.18",
  exports: false,
  failOnWarn: true,
} as const;

export default defineConfig([
  // The public exports and their declarations. publint and
  // attw check the packed package once, here.
  {
    ...shared,
    entry: {
      plugin: "src/plugin/index.ts",
      config: "src/config.ts",
      hook: "src/hook/runtime/index.ts",
      report: "src/cli/report.ts",
    },
    deps: { onlyBundle: [] },
    dts: { generator: "oxc" },
    publint: { level: "suggestion" },
    attw: { profile: "esm-only", level: "error" },
  },
  // Files that are run, not imported: the CLI (bin) and the eslint-comments plugin the base preset
  // loads by path. No declarations.
  {
    ...shared,
    entry: { "eslint-comments": "src/eslint-comments/index.ts", cli: "src/cli/index.ts" },
    dts: false,
    deps: { alwaysBundle: BUNDLED, onlyBundle: BUNDLED },
    plugins: [thirdPartyLicenses],
  },
]);
