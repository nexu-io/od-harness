import { existsSync, lstatSync } from "node:fs";
import path from "node:path";
import {
  HARNESS_PACKAGE,
  parseProjectJson,
  projectRoot,
  readProjectFile,
} from "./agent-project.ts";
import { checkCodexTrust } from "./codex-hooks.ts";
import { declaredHarnessVersions } from "./harness-source.ts";
import { shellCommand } from "./verify-process.ts";

function checkInstallation(root: string): string[] {
  const file = `node_modules/${HARNESS_PACKAGE}/package.json`;
  const content = readProjectFile(root, file);
  if (content === undefined) {
    return [`${HARNESS_PACKAGE} is missing. Run npm ci or pnpm install --frozen-lockfile.`];
  }
  const manifest = parseProjectJson(content, file);
  const versions = declaredHarnessVersions(root);
  if (versions.length === 0 || versions.some((version) => !version)) {
    return [`Pin ${HARNESS_PACKAGE} to an exact npm version in package.json or the pnpm catalog.`];
  }
  if (
    manifest["name"] !== HARNESS_PACKAGE ||
    versions.some((version) => version !== manifest["version"])
  ) {
    return [
      `Installed ${HARNESS_PACKAGE} does not match the declared version (${[...new Set(versions)].join(", ")}). Reinstall from the lockfile.`,
    ];
  }
  return [];
}

function spotlightNote(root: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== "darwin") return undefined;
  try {
    if (!lstatSync(path.join(root, ".git"), { throwIfNoEntry: false })?.isFile()) return undefined;
    const marker = ".metadata_never_index";
    const parentMarker = path.join(path.dirname(root), marker);
    if (existsSync(path.join(root, marker)) || existsSync(parentMarker)) return undefined;
    return `Reduce Spotlight indexing during parallel worktree runs with \`${shellCommand("touch", [parentMarker])}\`.`;
  } catch {
    // fail-open: the advisory cannot block doctor if worktree metadata is unreadable.
    return undefined;
  }
}

export async function runDoctor(
  cwd: string,
  platform: NodeJS.Platform = process.platform,
): Promise<{ ok: boolean; errors: string[]; notes: string[] }> {
  const root = projectRoot(cwd);
  const errors = checkInstallation(root);
  const notes =
    errors.length === 0 ? [`${HARNESS_PACKAGE} is installed at the declared version.`] : [];
  try {
    const trustErrors = await checkCodexTrust(root);
    errors.push(...trustErrors);
    if (trustErrors.length === 0) notes.push("Codex project hooks are enabled and trusted.");
  } catch (error) {
    errors.push(
      `Could not inspect Codex trust (${(error as Error).message}). Check that Codex CLI with hooks/list is on PATH.`,
    );
  }
  const advisory = spotlightNote(root, platform);
  if (advisory) notes.push(advisory);
  return { ok: errors.length === 0, errors, notes };
}
