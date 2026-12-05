// Shared by scripts/trial.ts and scripts/hit-compare.ts: export the lint scope of a product
// repository snapshot without writing to it, and the boundary configuration used on it.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

/** Directories the lint scope is taken from (the scope of the linter evaluation in ADR 0001). */
const SCOPE_DIRS = ["studio/src", "gateway", "shared", "tracking", "src"];
const SKIP_DIRS = new Set(["node_modules", "dist", "build", "vendor"]);

/**
 * Illustrative boundary used for the measurements: every file under studio/src outside the game
 * directories counts as shell. Real repositories configure their own boundary.
 */
const BOUNDARY = {
  shell: ["studio/src/"],
  product: [
    "studio/src/motion/game/",
    "studio/src/motion/gameAssetPreview/",
    "studio/src/super-agent/gamePublish/",
  ],
};
const STORAGE_WRAPPER = "studio/src/utils/safeStorage.ts";

/** Rule options and exemptions a consumer would add on top of the presets for these snapshots. */
export const CONSUMER_RULES: {
  rules: Record<string, unknown>;
  overrides: { files: string[]; rules: Record<string, unknown> }[];
} = {
  rules: {
    "od/no-shell-imports-product": ["error", BOUNDARY],
    "od/no-raw-storage": ["error", { wrapper: STORAGE_WRAPPER }],
  },
  overrides: [{ files: [STORAGE_WRAPPER], rules: { "od/no-raw-storage": "off" } }],
};

export interface Snapshot {
  repo: string;
  head: string;
  clean: boolean;
  tree: string;
  files: string[];
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** Lint scope (repo-relative, sorted): studio/src/**\/*.{ts,tsx}, {gateway,shared,tracking,src}/**\/*.ts, root *.ts; no tests, no .d.ts, no i18n. */
function lintScope(tree: string): string[] {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      const rel = path.relative(tree, abs).split(path.sep).join("/");
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && rel !== "studio/src/i18n") walk(abs);
      } else if (entry.isFile() && !/\.test\./.test(entry.name) && !entry.name.endsWith(".d.ts")) {
        const inStudio = rel.startsWith("studio/src/") && /\.tsx?$/.test(rel);
        const inTs = /^(gateway|shared|tracking|src)\//.test(rel) && rel.endsWith(".ts");
        const atRoot = !rel.includes("/") && rel.endsWith(".ts");
        if (inStudio || inTs || atRoot) files.push(rel);
      }
    }
  };
  walk(tree);
  return files.toSorted();
}

/**
 * Export the lint scope of `snapshot` (a git checkout) at HEAD into `<outDir>/tree` with
 * `git archive`. The snapshot itself is only read.
 */
export function exportSnapshot(snapshot: string, outDir: string): Snapshot {
  const head = git(snapshot, ["rev-parse", "--short=10", "HEAD"]);
  const clean = git(snapshot, ["status", "--porcelain"]) === "";
  const tree = path.join(outDir, "tree");
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(tree, { recursive: true });
  const rootTs = git(snapshot, ["ls-tree", "--name-only", "HEAD"])
    .split("\n")
    .filter((p) => p.endsWith(".ts"));
  const dirs = SCOPE_DIRS.filter(
    (d) => spawnSync("git", ["cat-file", "-e", `HEAD:${d}`], { cwd: snapshot }).status === 0,
  );
  const archive = execFileSync("git", ["archive", "--format=tar", "HEAD", ...dirs, ...rootTs], {
    cwd: snapshot,
    maxBuffer: 1024 * 1024 * 1024,
  });
  execFileSync("tar", ["-x", "-C", tree], { input: archive });
  return { repo: path.basename(path.resolve(snapshot)), head, clean, tree, files: lintScope(tree) };
}

/** Snapshot directories from the command line; prints usage and exits 2 when there are none. */
export function snapshotArgs(script: string): string[] {
  const args = process.argv.slice(2);
  const help = args.some((a) => a === "-h" || a === "--help");
  if (args.length === 0 || help) {
    const print = help ? console.log : console.error;
    print(`usage: node scripts/${script} <snapshot-dir> [<snapshot-dir> ...]`);
    print("Each <snapshot-dir> is a git checkout of a product repository; it is only read.");
    process.exit(help ? 0 : 2);
  }
  return args.map((a) => path.resolve(a));
}
