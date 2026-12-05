import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { compilePathPatterns } from "../plugin/utils/paths.ts";
import { listFiles } from "./git.ts";

const DOC_NAMES = ["AGENTS.md", "CLAUDE.md", "SKILL.md"];
const TRIGGERS = [...DOC_NAMES, "package.json"].map((name) => `**/${name}`);
const REFERENCES = /\]\(<?([^\s)>]+)>?|\x60([^\x60\s]+)\x60|^\s*@([^\s]+)\s*$/gm;

export function instructionPathsChanged(cwd: string, changed: string[], paths: string[]): boolean {
  if (changed.some(compilePathPatterns([...TRIGGERS, ...paths]))) return true;
  if (changed.length === 0) return false;

  const changedNames = new Set(changed.map((file) => path.posix.basename(file)));
  const docs = listFiles(
    cwd,
    DOC_NAMES.map((name) => `:(glob)**/${name}`),
  );
  for (const doc of docs) {
    const file = path.join(cwd, doc);
    if (!statSync(file, { throwIfNoEntry: false })?.isFile()) continue;
    const content = readFileSync(file, "utf8");
    for (const match of content.matchAll(REFERENCES)) {
      const ref = (match[1] ?? match[2] ?? match[3] ?? "").split("#")[0];
      if (!ref || /^(?:[a-z]+:|[/~])|[{}<>$]/i.test(ref)) continue;
      if (!ref.includes("/") && changedNames.has(ref)) return true;
      const targets = [path.posix.normalize(ref), path.posix.join(path.posix.dirname(doc), ref)];
      if (changed.some(compilePathPatterns(targets))) return true;
    }
  }
  return false;
}
