import {
  HARNESS_PACKAGE,
  parseProjectJson,
  projectRoot,
  readProjectFile,
} from "./agent-project.ts";
import { checkCodexTrust } from "./codex-hooks.ts";
import { declaredHarnessVersions } from "./harness-source.ts";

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

export async function runDoctor(
  cwd: string,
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
  return { ok: errors.length === 0, errors, notes };
}
