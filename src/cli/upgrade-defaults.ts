import path from "node:path";
import type { HookConfig } from "../hook/types.ts";
import { analyzeShellCommand } from "../hook/shell/expand.ts";
import { ensureProjectPath, readProjectFile, record } from "./agent-project.ts";
import type { HarnessHooks } from "./config.ts";
import { EnvironmentError, listFiles } from "./git.ts";
import { SCRIPT_EXTENSIONS, scriptPathspecs } from "./hiding.ts";
import { isOn, launcherPaths } from "./lint-config.ts";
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

function options(rule: unknown) {
  if (!Array.isArray(rule) || !isOn(rule)) return;
  return record(rule[1]);
}

// A bare ignore name matches a path component anywhere. An internal or leading
// slash anchors it to the config directory. A trailing slash requires a directory.
function ignored(file: string, pattern: string): boolean {
  if (/[*?[\]{}()!\\]/.test(pattern))
    return path.posix.matchesGlob(file, pattern.replace(/^\.\//, ""));
  const name = pattern.replace(/\/$/, "");
  if (!name) return false;
  const target = pattern.endsWith("/") ? path.posix.dirname(file) : file;
  if (!name.includes("/")) return target.split("/").includes(name);
  const relative = name.replace(/^\//, "");
  return target === relative || target.startsWith(relative + "/");
}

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
      if (ignore.some((pattern) => ignored(file, pattern))) return;
      const rule = entries.findLast(({ files }) => files.some(matches))?.rule;
      const opts = options(rule);
      if (opts?.allowLauncherEnv === true) return opts.requireLauncherEnvParameter !== false;
    },
  };
}

export function checkBreakingDefaults(
  root: string,
  hooks: HarnessHooks,
  notes: string[],
  scan?: { errors: string[]; policy: HookConfig },
): void {
  if (hooks.denyDeepPackageScripts === false)
    notes.push(`hooks.denyDeepPackageScripts: ${TRANSITION}`);
  let settings: ReturnType<typeof launcherSettings>;
  try {
    settings = launcherSettings(root);
  } catch (error) {
    if (scan) throw error;
    // Ordinary doctor keeps lint configuration diagnostics advisory.
    notes.push((error as Error).message);
    return;
  }
  if (settings.deprecated) notes.push(`${RULE} requireLauncherEnvParameter: ${TRANSITION}`);
  if (!scan) return;
  const { errors, policy } = scan;
  const deny = policy.denyDeepPackageScripts !== false;
  for (const file of listFiles(root, [":(glob)**/package.json"])) {
    const scripts = record(readJson(root, file)?.scripts);
    if (!scripts) continue;
    const cwd = path.dirname(path.join(root, file));
    for (const [name, body] of Object.entries(scripts)) {
      if (typeof body !== "string") continue;
      const command = `npm run -- '${name.replaceAll("'", "'\\''")}'`;
      const analysis = analyzeShellCommand(command, cwd, root);
      if (!analysis.opaqueSegments.some((segment) => segment.scriptDepthExceeded)) continue;
      const output = deny ? errors : notes;
      output.push(
        `${file} (scripts[${JSON.stringify(name)}]): pre-bash would deny this chain under 0.9 defaults. Split the chain or call an inspectable sub-script directly. Temporary opt-out in .harness/config.json: hooks.denyDeepPackageScripts=false in both the launch project and the active checkout.`,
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
