import { statSync } from "node:fs";
import path from "node:path";
import { compilePathPatterns } from "../plugin/utils/paths.ts";
import { SCRIPT_EXTENSIONS } from "./hiding.ts";
import type { TestProject } from "./verify-config.ts";

const TEST_FILE = /\.test\.[^/]+$/;
const SCRIPT = new RegExp(`\\.(?:${SCRIPT_EXTENSIONS.join("|")})$`);

export function testCandidates(
  changed: string[],
  present: ReadonlySet<string>,
  project: TestProject,
): string[] {
  const inPaths = compilePathPatterns(project.paths);
  const inRoots = compilePathPatterns(
    project.roots.map((root) => (root === "." ? "**" : `${root.replace(/\/$/, "")}/**`)),
  );
  return changed.filter((file) => {
    if (!TEST_FILE.test(file)) return SCRIPT.test(file) && inPaths(file);
    if (!present.has(file)) return false;
    return project.glob === undefined
      ? inPaths(file) || inRoots(file)
      : path.matchesGlob(file, project.glob);
  });
}

export function selectTests(
  cwd: string,
  files: string[],
  changed: string[],
  project: TestProject,
): string[] {
  const inRoots = compilePathPatterns(
    project.roots.map((root) => (root === "." ? "**" : `${root.replace(/\/$/, "")}/**`)),
  );
  const selected = new Set(changed.filter((file) => TEST_FILE.test(file)));
  const stems = new Set<string>();
  const byDirectory = new Map<string, Set<string>>();
  for (const file of changed) {
    if (TEST_FILE.test(file)) continue;
    const stem = path.posix.basename(file).split(".")[0];
    if (!stem) continue;
    const dir = path.posix.dirname(file);
    const names = byDirectory.get(dir) ?? new Set<string>();
    names.add(stem);
    byDirectory.set(dir, names);
    stems.add(stem);
  }
  for (const file of files) {
    if (!TEST_FILE.test(file)) continue;
    if (project.glob && !path.matchesGlob(file, project.glob)) continue;
    const names = inRoots(file) ? stems : byDirectory.get(path.posix.dirname(file));
    if (names && [...names].some((stem) => path.posix.basename(file).startsWith(stem))) {
      selected.add(file);
    }
  }
  return [...selected]
    .toSorted()
    .map((file) => path.resolve(cwd, file))
    .filter((file) => statSync(file, { throwIfNoEntry: false })?.isFile());
}
