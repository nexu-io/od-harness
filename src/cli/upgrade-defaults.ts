import path from "node:path";
import { analyzeShellCommand } from "../hook/shell/expand.ts";
import { ensureProjectPath, readProjectFile, record } from "./agent-project.ts";
import type { HarnessHooks } from "./config.ts";
import { EnvironmentError, listFiles } from "./git.ts";
import { SCRIPT_EXTENSIONS, scriptPathspecs } from "./hiding.ts";
import { launcherPaths } from "./lint-config.ts";
import { launcherFallbacks } from "./upgrade-launchers.ts";

const RULE = "od/no-process-env";
const TRANSITION =
  "false is deprecated. Use it only during migration. Removal is planned no earlier than 0.10.";
const LINT = ".oxlintrc.json";

// Oxlint accepts JSON with comments. Preserve quoted URLs and glob patterns.
function lintJson(text: string): string {
  return text
    .replace(/"(?:[^"\\]|\\.)*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (token) =>
      token.startsWith("/") ? " " : token,
    )
    .replace(/"(?:[^"\\]|\\.)*"|,(?=\s*[}\]])/g, (token) => (token === "," ? "" : token));
}

function readJson(root: string, file: string) {
  if (ensureProjectPath(root, file) === undefined) return;
  const text = readProjectFile(root, file);
  if (text === undefined) return;
  try {
    const content = text.replace(/^\uFEFF/, "");
    return record(JSON.parse(file === LINT ? lintJson(content) : content));
  } catch {
    if (file === LINT)
      throw new EnvironmentError(`Could not inspect ${LINT} for launcher defaults.`);
    // Invalid manifests remain unresolved, as in the hook. Never echo their contents.
    return undefined;
  }
}

function strings(input: unknown): string[] {
  return Array.isArray(input) ? input.filter((item) => typeof item === "string") : [];
}

const setting = (entry: unknown) => record(record(entry)?.rules)?.[RULE];

const options = (rule: unknown) => (Array.isArray(rule) ? record(rule[1]) : undefined);

function launcherSettings(root: string) {
  const config = readJson(root, LINT);
  const entries = [{ files: ["**"], rule: setting(config) }];
  if (strings(config?.extends).some((file) => /(?:^|\/)presets\/node-runtime\.json$/.test(file))) {
    entries.push({ files: launcherPaths, rule: ["error", { allowLauncherEnv: true }] });
  }
  if (Array.isArray(config?.overrides)) {
    for (const entry of config.overrides) {
      const rule = setting(entry);
      if (rule !== undefined) entries.push({ files: strings(record(entry)?.files), rule });
    }
  }
  const ignore = strings(config?.ignorePatterns);
  return {
    deprecated: entries.some(({ rule }) => options(rule)?.requireLauncherEnvParameter === false),
    enabled: entries.some(({ rule }) => options(rule)?.allowLauncherEnv === true),
    forFile(file: string) {
      const matches = (pattern: string) =>
        path.posix.matchesGlob(file, pattern.replace(/^\.\//, ""));
      if (ignore.some(matches)) return;
      const rule = entries.findLast(({ files }) => files.some(matches))?.rule;
      if (!Array.isArray(rule) || ["off", "allow", 0].includes(rule[0])) return;
      const opts = options(rule);
      if (opts?.allowLauncherEnv === true) return opts.requireLauncherEnvParameter !== false;
    },
  };
}

function transitionNotes(hooks: HarnessHooks, deprecated: boolean): string[] {
  const notes = [];
  if (hooks.denyDeepPackageScripts === false)
    notes.push(`hooks.denyDeepPackageScripts: ${TRANSITION}`);
  if (deprecated) notes.push(`${RULE} requireLauncherEnvParameter: ${TRANSITION}`);
  return notes;
}

export function checkBreakingDefaults(
  root: string,
  hooks: HarnessHooks,
  notes: string[],
  errors?: string[],
): void {
  const settings = launcherSettings(root);
  notes.push(...transitionNotes(hooks, settings.deprecated));
  if (!errors) return;
  for (const file of listFiles(root, [":(glob)**/package.json"])) {
    const scripts = record(readJson(root, file)?.scripts);
    if (!scripts) continue;
    const cwd = path.dirname(path.join(root, file));
    for (const [name, body] of Object.entries(scripts)) {
      if (typeof body !== "string") continue;
      const command = `npm run -- '${name.replaceAll("'", "'\\''")}'`;
      const analysis = analyzeShellCommand(command, cwd, root);
      if (!analysis.opaqueSegments.some((segment) => segment.scriptDepthExceeded)) continue;
      const output = hooks.denyDeepPackageScripts === false ? notes : errors;
      output.push(
        `${file} (scripts[${JSON.stringify(name)}]): pre-bash would deny this chain under 0.9 defaults. Split the chain or call an inspectable sub-script directly. Temporary opt-out in .harness/config.json: hooks.denyDeepPackageScripts=false.`,
      );
    }
  }
  if (!settings.enabled) return;
  for (const file of listFiles(root, scriptPathspecs(SCRIPT_EXTENSIONS))) {
    const strict = settings.forFile(file);
    if (strict === undefined || ensureProjectPath(root, file) === undefined) continue;
    const source = readProjectFile(root, file);
    if (!source?.includes("??")) continue;
    for (const line of launcherFallbacks(file, source)) {
      const output = strict ? errors : notes;
      output.push(
        `${file}:${line} ${RULE}: launcher fallback under 0.9 defaults. Move the env default into a function parameter or pass env explicitly. Temporary opt-out in .oxlintrc.json: keep allowLauncherEnv=true and set requireLauncherEnvParameter=false in the matching rule tuple.`,
      );
    }
  }
}
