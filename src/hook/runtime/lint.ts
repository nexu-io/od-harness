import { existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { changedLines } from "../../cli/git.ts";
import { parseSuppressions, SUPPRESSIONS } from "../../cli/suppressions.ts";
import { missing, readOptional, type HookIO } from "./io.ts";

interface Diagnostic {
  message: string;
  code?: string;
  help?: string;
  labels?: { span?: { line?: number; column?: number } }[];
}

const SOURCE_FILE = /\.(?:[cm]?[jt]s|[jt]sx|vue|svelte|astro)$/i;

export async function lintEditedFile(io: HookIO, root: string, file: string): Promise<string[]> {
  if (!SOURCE_FILE.test(file)) return [];
  try {
    if (!statSync(path.join(root, file)).isFile()) return [];
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }

  const requireFromRepo = createRequire(path.join(root, "package.json"));
  let manifestPath: string;
  try {
    manifestPath = requireFromRepo.resolve("oxlint/package.json");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "MODULE_NOT_FOUND") throw error;
    return ["Oxlint is not installed. Run npm ci or pnpm install --frozen-lockfile."];
  }
  const config = ".oxlintrc.json";
  const oxlint = path.join(path.dirname(manifestPath), "bin/oxlint");
  const result = await io.command(
    root,
    process.execPath,
    [
      oxlint,
      ...(existsSync(path.join(root, config)) ? ["-c", config] : []),
      "--format=json",
      "--threads=1",
      "--deny-warnings",
      "--no-error-on-unmatched-pattern",
      "--",
      file,
    ],
    4 * 1024 * 1024,
  );
  if (result.status === 0) return [];
  let diagnostics: (Diagnostic & { filename?: string })[] | undefined;
  try {
    diagnostics = (
      JSON.parse(result.stdout) as { diagnostics?: (Diagnostic & { filename?: string })[] }
    ).diagnostics;
  } catch {
    throw new Error(`Oxlint could not lint ${file} (exit ${result.status})`);
  }
  if (!Array.isArray(diagnostics)) throw new Error(`Oxlint supplied no diagnostics for ${file}`);
  const reports = diagnostics.filter((d) => d.filename);
  if (reports.length === 0)
    throw new Error(`Oxlint could not lint ${file} (exit ${result.status})`);

  const baselineText = readOptional(path.join(root, SUPPRESSIONS));
  const baseline =
    baselineText === undefined ? undefined : parseSuppressions(baselineText, SUPPRESSIONS)[file];
  const head = baseline ? io.git(root, ["rev-parse", "--verify", "HEAD"], 128)?.trim() : undefined;
  const lines = head
    ? (changedLines(root, head, [`:(literal)${file}`], (cwd, args) => io.git(cwd, args) ?? "").get(
        file,
      ) ?? [])
    : [];
  const changed = (diagnostic: Diagnostic): boolean => {
    const line = diagnostic.labels?.[0]?.span?.line;
    return line !== undefined && lines.some(([start, end]) => start <= line && line <= end);
  };
  const seen = new Map<string, number>();
  const messages: string[] = [];
  for (const diagnostic of reports.toSorted((a, b) => Number(changed(a)) - Number(changed(b)))) {
    const rule = diagnostic.code?.replace(/^([\w-]+)\((.+)\)$/, "$1/$2");
    const key = rule?.startsWith("eslint/") ? rule.slice(7) : rule;
    if (key) {
      const count = (seen.get(key) ?? 0) + 1;
      seen.set(key, count);
      if (count <= (baseline?.[rule ?? key]?.count ?? baseline?.[key]?.count ?? 0)) continue;
    }
    const { line = 1, column = 1 } = diagnostic.labels?.[0]?.span ?? {};
    messages.push(
      `${file}:${line}:${column} ${rule ? `[${rule}] ` : ""}${diagnostic.message}${diagnostic.help ? ` ${diagnostic.help}` : ""}`,
    );
  }
  return messages;
}
