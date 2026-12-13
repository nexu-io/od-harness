import { randomUUID } from "node:crypto";
import {
  globSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  AGY_SETTINGS,
  claudeSettings,
  type ClaudeSandboxSettings,
  CODEX_SETTINGS,
} from "./agent-hooks.ts";
import {
  checkClaudeSandboxPreconditions,
  claudePaths,
  claudeSandbox,
  codexPaths,
  parseSandboxRecord,
  SANDBOX_RECORD,
  sandboxRecordFile,
} from "./agent-sandbox.ts";
import { CODEX_CONFIG, codexConfig } from "./codex-sandbox.ts";
import { CODEX_HOOKS, parseProjectJson, projectRoot, readProjectFile } from "./agent-project.ts";
import { checkCodeowners } from "./codeowners.ts";
import { CODEX_RULES } from "./codex-rules.ts";
import { UsageError, commonGitDir, repositoryRoot } from "./git.ts";
import { readHarnessHooks } from "./config.ts";
import { checkHarnessSource } from "./harness-source.ts";

const CLAUDE_SETTINGS = ".claude/settings.json";
const CLAUDE_LOCAL = ".claude/settings.local.json";
const ATTRIBUTES = ".gitattributes";
const ATTRIBUTES_MARKER = "# od-harness: generated skill copies";
const SKILL_PATTERNS = ["/.agents/skills/od-*/**", "/.claude/skills/od-*/**"];
const GENERATED_ATTRIBUTE = /^[-!]?linguist-generated(?:=\S*)?$/;
const TEXT_ATTRIBUTE = /^[-!]?text(?:=\S*)?$/;
const GENERATED_VALUE = "linguist-generated=true";
const TEXT_VALUE = "-text";

function gitAttributes(existing: string, notes: string[]): string {
  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const equivalentRules = new Map<string, string>();
  const coveredByUserRules = new Set<string>();
  const conflicts = new Set<string>();
  const userLines = existing.split(/\r?\n/).filter((line) => {
    const trimmed = line.trim();
    if (trimmed === ATTRIBUTES_MARKER) return false;
    if (trimmed.startsWith("#")) return true;
    const [rawPattern, ...attributes] = trimmed.split(/\s+/);
    const pattern = rawPattern?.replace(/^"(.*)"$/, "$1");

    // Git uses the last assignment to each attribute.
    const generated = attributes.findLast((attribute) => GENERATED_ATTRIBUTE.test(attribute));
    const text = attributes.findLast((attribute) => TEXT_ATTRIBUTE.test(attribute));
    const equivalent = generated === GENERATED_VALUE && text === TEXT_VALUE;
    const conflicting =
      (generated !== undefined && generated !== GENERATED_VALUE) ||
      (text !== undefined && text !== TEXT_VALUE);
    if (pattern === undefined || !SKILL_PATTERNS.includes(pattern)) {
      // A later pattern may overlap the skill paths. Keep the generated overrides last.
      if (conflicting) coveredByUserRules.clear();
      return true;
    }
    if (conflicting) conflicts.add(pattern);

    // Preserve custom attributes and explicit text modes from user rules.
    const managed =
      generated !== undefined &&
      attributes.every(
        (attribute) => GENERATED_ATTRIBUTE.test(attribute) || /^[-!]?text$/.test(attribute),
      );
    if (managed) {
      if (equivalent) equivalentRules.set(pattern, line);
      return false;
    }
    if (equivalent) coveredByUserRules.add(pattern);
    if (conflicting) {
      coveredByUserRules.delete(pattern);
      equivalentRules.delete(pattern);
    }
    return true;
  });
  if (conflicts.size > 0) {
    notes.push(
      `${ATTRIBUTES} has conflicting skill attributes for ${[...conflicts].join(", ")}. od-harness uses ${GENERATED_VALUE} ${TEXT_VALUE}.`,
    );
  }
  const generatedRules = SKILL_PATTERNS.filter((pattern) => !coveredByUserRules.has(pattern)).map(
    (pattern) => equivalentRules.get(pattern) ?? `${pattern} ${GENERATED_VALUE} ${TEXT_VALUE}`,
  );
  if (generatedRules.length === 0) return userLines.join(eol);
  if (userLines.at(-1) === "") userLines.pop();
  return [...userLines, ATTRIBUTES_MARKER, ...generatedRules, ""].join(eol);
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
    for (const reference of globSync("references/**/*", {
      cwd: source,
    }).toSorted()) {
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

/** A template that returns planned content, or `null` to leave the file alone. */
function fixed(content: string | undefined | null): (() => string | undefined) | null {
  return content === null ? null : () => content;
}

/**
 * Plan the sandbox preset before anything is written: the Claude Code `sandbox` key, the Codex
 * config and the record of what init added. Conflicts throw here, so init writes nothing.
 * `null` means init leaves the file alone.
 */
function readLocalSettings(
  root: string,
  file: string | undefined,
): Record<string, unknown> | undefined {
  if (file === undefined) {
    // An absolute path outside this checkout, which Claude Code reads through links too.
    const stat = statSync(root, { throwIfNoEntry: false });
    if (stat === undefined) return undefined;
    if (!stat.isFile()) throw new UsageError(`${root} must be a file`);
    return parseProjectJson(readFileSync(root, "utf8"), root);
  }
  ensureProjectPath(root, file);
  const text = readProjectFile(root, file);
  return text === undefined ? undefined : parseProjectJson(text, file);
}

/** In a linked worktree, the main checkout's local settings, which Claude Code also reads. */
function mainCheckoutLocal(root: string): string | undefined {
  const common = commonGitDir(root);
  if (path.basename(common) !== ".git") return undefined;
  const main = path.dirname(common);
  const top = repositoryRoot(root);
  if (realpathSync(main) === realpathSync(top)) return undefined;
  return path.join(main, path.relative(top, root), CLAUDE_LOCAL);
}

function planSandbox(
  root: string,
  agents: readonly string[],
  skills: readonly string[],
  denyFiles: readonly string[],
  notes: string[],
): {
  claude: ClaudeSandboxSettings;
  codex: string | undefined | null;
  record: string | undefined | null;
  /** The files the plan was computed from, as read. */
  read: Map<string, string | undefined>;
} {
  ensureProjectPath(root, SANDBOX_RECORD);
  const recordText = readProjectFile(root, SANDBOX_RECORD);
  const previous = parseSandboxRecord(recordText);
  const claudeOn = agents.includes("claude");
  const codexOn = agents.includes("codex");

  ensureProjectPath(root, CLAUDE_SETTINGS);
  const shared = readProjectFile(root, CLAUDE_SETTINGS);
  const read = new Map([
    [SANDBOX_RECORD, recordText],
    [CLAUDE_SETTINGS, shared],
  ]);
  const settings = shared === undefined ? {} : parseProjectJson(shared, CLAUDE_SETTINGS);
  if (claudeOn) {
    const local: [string, Record<string, unknown> | undefined][] = [
      [CLAUDE_SETTINGS, settings],
      [CLAUDE_LOCAL, readLocalSettings(root, CLAUDE_LOCAL)],
    ];
    const main = mainCheckoutLocal(root);
    if (main !== undefined) local.push([main, readLocalSettings(main, undefined)]);
    notes.push(...checkClaudeSandboxPreconditions(local));
  }
  const claude = claudeSandbox(
    settings["sandbox"],
    claudeOn,
    previous.claude,
    claudePaths(skills, denyFiles),
    CLAUDE_SETTINGS,
  );

  // A link or other non-file Codex config is the user's business while init has nothing there.
  const codexStat = lstatSync(path.join(root, CODEX_CONFIG), {
    throwIfNoEntry: false,
  });
  const untouched = !codexOn && !previous.codex && codexStat !== undefined && !codexStat.isFile();
  if (!untouched) ensureProjectPath(root, CODEX_CONFIG);
  const codexText = untouched ? undefined : readProjectFile(root, CODEX_CONFIG);
  if (!untouched) read.set(CODEX_CONFIG, codexText);
  const codex = untouched
    ? { content: null, record: undefined, notes: [] }
    : codexConfig(codexText, codexOn, previous.codex, codexPaths(skills, denyFiles));
  notes.push(...codex.notes);
  const record = sandboxRecordFile({
    ...(claude.record ? { claude: claude.record } : {}),
    ...(codex.record ? { codex: codex.record } : {}),
  });
  return {
    claude: { value: claude.value, enabled: claudeOn },
    codex: codex.content,
    record: record ?? (recordText === undefined ? null : undefined),
    read,
  };
}

export function runInit(
  cwd: string,
  check: boolean,
): { ok: boolean; errors: string[]; notes: string[] } {
  const root = projectRoot(cwd);
  const notes: string[] = [];
  const harness = readHarnessHooks(root);
  const sandbox = harness.sandbox ?? [];
  const skillFileMap = bundledSkillFiles();
  const skills = [
    ...new Set([...skillFileMap.keys()].map((file) => file.split("/")[2] ?? "")),
  ].filter((name) => name.startsWith("od-"));
  const plan = planSandbox(root, sandbox, skills, harness.denyFiles ?? [], notes);
  // A template returns the content, or `undefined` to remove a file init owns; `null` skips a file.
  const templates: Record<string, ((existing: string | undefined) => string | undefined) | null> = {
    [CLAUDE_SETTINGS]: (existing: string | undefined) => {
      const settings = claudeSettings(existing, CLAUDE_SETTINGS, plan.claude);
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
    [CODEX_CONFIG]: fixed(plan.codex),
    [SANDBOX_RECORD]: fixed(plan.record),
    "CLAUDE.md": () => "@AGENTS.md\n",
    [ATTRIBUTES]: (existing: string | undefined) => gitAttributes(existing ?? "", notes),
  };
  const files = Object.entries(templates).flatMap(([file, template]) => {
    if (template === null) return [];
    const mode = ensureProjectPath(root, file);
    const existing = readProjectFile(root, file);
    if (plan.read.has(file) && plan.read.get(file) !== existing) {
      throw new UsageError(`${file} changed while od-harness init ran. Run od-harness init again.`);
    }
    const expected = template(existing);
    // An optional file (sandbox preset) that is neither needed nor present.
    if (expected === undefined && existing === undefined) return [];
    return [
      {
        file,
        mode,
        existing,
        expected,
        matches:
          expected !== undefined &&
          existing?.replaceAll("\r\n", "\n") === expected.replaceAll("\r\n", "\n"),
      },
    ];
  });
  const skillFiles = Array.from(skillFileMap, ([file, expected]) => {
    const mode = ensureProjectPath(root, file);
    const matches = mode !== undefined && expected.equals(readFileSync(path.join(root, file)));
    return { file, mode, expected, matches };
  });
  // The record goes last, so a run that stops early leaves settings the record does not match.
  const generatedFiles = [
    ...files.filter(({ file }) => file !== SANDBOX_RECORD),
    ...skillFiles,
    ...files.filter(({ file }) => file === SANDBOX_RECORD),
  ];
  const errors: string[] = [];
  // Write nothing when a file changed since init read it: the edit makes the file the user's again,
  // and a partial write would leave settings and record apart.
  const changed = check
    ? []
    : files.filter(
        ({ file, existing, matches }) => !matches && readProjectFile(root, file) !== existing,
      );
  if (changed.length > 0) {
    throw new UsageError(
      `${changed.map(({ file }) => file).join(", ")} changed while od-harness init ran. Nothing was written; run od-harness init again.`,
    );
  }
  for (const { file, mode, expected, matches } of generatedFiles) {
    if (matches) continue;
    if (check) {
      const state =
        mode === undefined
          ? "is missing"
          : expected === undefined
            ? "is no longer generated"
            : "differs from generated configuration";
      errors.push(`${file} ${state}. Run od-harness init.`);
    } else if (
      files.some((entry) => entry.file === file && readProjectFile(root, file) !== entry.existing)
    ) {
      // Saved after init read it: keep the user's file and stop before the record.
      errors.push(
        `${file} changed while od-harness init ran and was left as it is. The files this run wrote before it (listed above) may need restoring from version control before you run od-harness init again.`,
      );
      break;
    } else if (expected === undefined) {
      rmSync(path.join(root, file));
      notes.push(`Removed ${file}`);
    } else {
      replaceFile(path.join(root, file), expected, mode);
      notes.push(`Wrote ${file}`);
      if (file === CODEX_HOOKS && mode !== undefined) {
        notes.push(
          "Review and trust changed hooks again in Codex /hooks, then run od-harness doctor. Codex skips untrusted hooks.",
        );
      }
    }
  }
  const claude = files.find(({ file }) => file === CLAUDE_SETTINGS)?.expected;
  if (claude && parseProjectJson(claude, CLAUDE_SETTINGS)["disableAllHooks"] === true) {
    errors.push(`Remove disableAllHooks from ${CLAUDE_SETTINGS} to enable Claude Code hooks.`);
  }
  if (check) {
    const generated = generatedFiles
      .filter(({ expected }) => expected !== undefined)
      .map(({ file }) => file);
    errors.push(...checkCodeowners(root, generated), ...checkHarnessSource(root));
  }
  return { ok: errors.length === 0, errors, notes };
}
