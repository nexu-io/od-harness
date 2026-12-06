import { randomUUID } from "node:crypto";
import {
  globSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { AGY_SETTINGS, claudeSettings, CODEX_SETTINGS } from "./agent-hooks.ts";
import { CODEX_HOOKS, parseProjectJson, projectRoot, readProjectFile } from "./agent-project.ts";
import { checkCodeowners } from "./codeowners.ts";
import { CODEX_RULES } from "./codex-rules.ts";
import { UsageError } from "./git.ts";
import { checkHarnessSource } from "./harness-source.ts";

const CLAUDE_SETTINGS = ".claude/settings.json";
const ATTRIBUTES = ".gitattributes";
const ATTRIBUTES_MARKER = "# od-harness: generated skill copies";
const SKILL_PATTERNS = ["/.agents/skills/od-*/**", "/.claude/skills/od-*/**"];

function gitAttributes(existing: string): string {
  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const userLines = existing.split(/\r?\n/).filter((line) => {
    if (line === ATTRIBUTES_MARKER) return false;
    const [pattern, ...attributes] = line.trim().split(/\s+/);
    if (!pattern || !SKILL_PATTERNS.includes(pattern)) return true;
    return !(
      attributes.length <= 2 &&
      attributes.filter((attribute) => /^[-!]?linguist-generated(?:=\S+)?$/.test(attribute))
        .length === 1 &&
      (attributes.length === 1 || attributes.some((attribute) => /^[-!]?text$/.test(attribute)))
    );
  });
  if (userLines.at(-1) === "") userLines.pop();
  return [
    ...userLines,
    ATTRIBUTES_MARKER,
    ...SKILL_PATTERNS.map((pattern) => `${pattern} linguist-generated=true -text`),
    "",
  ].join(eol);
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function ensureProjectPath(root: string, file: string): number | undefined {
  const parts = file.split("/");
  let resolved = root;
  for (const [index, part] of parts.entries()) {
    resolved = path.join(resolved, part);
    const stat = lstatSync(resolved, { throwIfNoEntry: false });
    if (!stat) return undefined;
    const leaf = index === parts.length - 1;
    if (leaf ? !stat.isFile() : !stat.isDirectory()) {
      throw new UsageError(`${file} must be a regular file inside the working tree`);
    }
    if (leaf) return stat.mode & 0o777;
  }
  return undefined;
}

function replaceFile(file: string, content: string | Buffer, mode: number | undefined): void {
  const directory = path.dirname(file);
  mkdirSync(directory, { recursive: true });
  const temporary = path.join(directory, `.od-harness-${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, content, { flag: "wx", mode });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function bundledSkillFiles(): Map<string, Buffer> {
  const skills = path.resolve(
    import.meta.dirname,
    import.meta.filename.endsWith(".ts") ? "../../skills" : "../skills",
  );
  const files = new Map<string, Buffer>();
  for (const name of readdirSync(skills).toSorted()) {
    if (!name.startsWith("od-")) continue;
    const source = path.join(skills, name);
    const skill = readFileSync(path.join(source, "SKILL.md"));
    files.set(`.agents/skills/${name}/SKILL.md`, skill);
    files.set(`.claude/skills/${name}/SKILL.md`, skill);
    for (const reference of globSync("references/**/*", { cwd: source }).toSorted()) {
      const file = path.join(source, reference);
      if (lstatSync(file).isFile()) {
        files.set(
          `.agents/skills/${name}/${reference.split(path.sep).join("/")}`,
          readFileSync(file),
        );
      }
    }
  }
  return files;
}

export function runInit(
  cwd: string,
  check: boolean,
): { ok: boolean; errors: string[]; notes: string[] } {
  const root = projectRoot(cwd);
  const templates = {
    [CLAUDE_SETTINGS]: (existing: string | undefined) => {
      const settings = claudeSettings(existing, CLAUDE_SETTINGS);
      if (
        existing !== undefined &&
        isDeepStrictEqual(settings, parseProjectJson(existing, CLAUDE_SETTINGS))
      )
        return existing;
      return json(settings);
    },
    [CODEX_HOOKS]: () => json(CODEX_SETTINGS),
    ".codex/rules/od-harness.rules": () => CODEX_RULES,
    ".agents/hooks.json": () => json(AGY_SETTINGS),
    "CLAUDE.md": () => "@AGENTS.md\n",
    [ATTRIBUTES]: (existing: string | undefined) => gitAttributes(existing ?? ""),
  };
  const files = Object.entries(templates).map(([file, template]) => {
    const mode = ensureProjectPath(root, file);
    const existing = readProjectFile(root, file);
    const expected = template(existing);
    return {
      file,
      mode,
      expected,
      matches: existing?.replaceAll("\r\n", "\n") === expected.replaceAll("\r\n", "\n"),
    };
  });
  const skillFiles = Array.from(bundledSkillFiles(), ([file, expected]) => {
    const mode = ensureProjectPath(root, file);
    const matches = mode !== undefined && expected.equals(readFileSync(path.join(root, file)));
    return { file, mode, expected, matches };
  });
  const generatedFiles = [...files, ...skillFiles];
  const errors: string[] = [];
  const notes: string[] = [];
  for (const { file, mode, expected, matches } of generatedFiles) {
    if (matches) continue;
    if (check) {
      errors.push(
        `${file} ${mode === undefined ? "is missing" : "differs from generated configuration"}. Run od-harness init.`,
      );
    } else {
      replaceFile(path.join(root, file), expected, mode);
      notes.push(`Wrote ${file}`);
    }
  }
  const claude = files.find(({ file }) => file === CLAUDE_SETTINGS)?.expected;
  if (claude && parseProjectJson(claude, CLAUDE_SETTINGS)["disableAllHooks"] === true) {
    errors.push(`Remove disableAllHooks from ${CLAUDE_SETTINGS} to enable Claude Code hooks.`);
  }
  if (check) {
    const generated = generatedFiles.map(({ file }) => file);
    errors.push(...checkCodeowners(root, generated), ...checkHarnessSource(root));
  }
  return { ok: errors.length === 0, errors, notes };
}
