import { realpathSync } from "node:fs";
import path from "node:path";
import { readHarnessSettings } from "../config.ts";
import { listFiles } from "../git.ts";
import { finding, type Finding } from "../reporter.ts";
import {
  AGENTS,
  CLAUDE,
  CLAUDE_IMPORT,
  agentExclusion,
  ancestors,
  exactPathExists,
  fileInfo,
  instructionFiles,
  objectSetting,
  readDocument,
  repositoryRoot,
} from "./files.ts";
import { normalizeEol } from "./markdown.ts";
import { localTarget, references } from "./references.ts";

const LIMITS = { root: 12_288, file: 24_000, chain: 28_672 };
const SCOPED_FIX =
  "Move directory-specific sections to nested AGENTS.md files and move workflows to a skill.";
const BUDGETS = {
  root: { label: "Expanded root instructions", fix: SCOPED_FIX },
  file: {
    label: "Expanded instruction file",
    fix: "Move optional sections into linked documentation instead of importing them.",
  },
  chain: {
    label: "Expanded AGENTS.md chain",
    fix: "Remove repeated guidance from the chain and move workflows into a skill.",
  },
};

interface SizeResult {
  ok: boolean;
  checked: number;
  findings: Finding[];
}

interface Document {
  bytes: number;
  includes: { file: string; bytes: number }[];
}

export function runAgentsSize({ cwd: directory }: { cwd: string }): SizeResult {
  const cwd = repositoryRoot(directory);
  const settings = readHarnessSettings(cwd);
  const excluded = agentExclusion(objectSetting(settings.agents, "agents"));
  const files = instructionFiles(listFiles(cwd), excluded);
  const exists = exactPathExists(cwd);
  const documents = new Map<string, Document | undefined>();

  function load(file: string): Document | undefined {
    if (documents.has(file)) return documents.get(file);
    const text = readDocument(cwd, file);
    if (text === undefined) {
      documents.set(file, undefined);
      return undefined;
    }
    const normalized = normalizeEol(text);
    const bytes = Buffer.byteLength(normalized);
    const stub = path.posix.basename(file) === CLAUDE && normalized === `${CLAUDE_IMPORT}\n`;
    const includes = [];
    for (const { value, includeBytes } of references(normalized)) {
      if (includeBytes === undefined) continue;
      const target = localTarget(file, value);
      if (target === undefined || excluded(target) || !exists(target)) continue;
      const absolute = path.join(cwd, target);
      if (fileInfo(absolute)?.isFile() && realpathSync(absolute) === absolute) {
        includes.push({ file: target, bytes: stub ? bytes : includeBytes });
      }
    }
    const document = { bytes, includes };
    documents.set(file, document);
    return document;
  }

  const expanded = new Map<string, number>();
  function expand(file: string, active: Set<string>): { bytes?: number; cyclic: boolean } {
    if (active.has(file)) return { cyclic: true };
    const cached = expanded.get(file);
    if (cached !== undefined) return { bytes: cached, cyclic: false };
    const document = load(file);
    if (document === undefined) return { cyclic: false };
    active.add(file);
    let bytes = document.bytes;
    let cyclic = false;
    for (const include of document.includes) {
      const nested = expand(include.file, active);
      cyclic ||= nested.cyclic;
      if (nested.bytes !== undefined) bytes += nested.bytes - include.bytes;
    }
    active.delete(file);
    if (!cyclic) expanded.set(file, bytes);
    return { bytes, cyclic };
  }

  const findings: Finding[] = [];
  function report(kind: keyof typeof LIMITS, file: string, bytes: number, target = file): void {
    const limit = LIMITS[kind];
    if (bytes <= limit) return;
    const { label, fix } = BUDGETS[kind];
    findings.push(
      finding({
        ruleId: `agents-size/${kind}`,
        file,
        line: 1,
        kind,
        target,
        bytes,
        limit,
        fix,
        message: `${label} is ${bytes} B (limit ${limit} B).`,
        docs: "https://github.com/nexu-io/od-harness/blob/main/docs/agents.md#instruction-budgets",
      }),
    );
  }

  let checked = 0;
  const scoped = new Map<string, number>();
  for (const file of files) {
    const { bytes } = expand(file, new Set());
    if (bytes === undefined) continue;
    checked++;
    if (file === AGENTS) report("root", file, bytes);
    report("file", file, bytes);
    if (path.posix.basename(file) === AGENTS) scoped.set(file, bytes);
  }
  const parents = new Set<string>();
  const chains = new Map<string, string[]>();
  for (const file of scoped.keys()) {
    if (file === AGENTS) continue;
    const chain = ancestors(path.posix.dirname(file))
      .toReversed()
      .map((parent) => path.posix.join(parent, AGENTS))
      .filter((parent) => scoped.has(parent));
    for (const parent of chain) parents.add(parent);
    chains.set(file, [...chain, file]);
  }
  for (const [file] of scoped) {
    if (parents.has(file)) continue;
    const chain = chains.get(file) ?? [file];
    const bytes = chain.reduce((total, member) => total + (scoped.get(member) ?? 0), 0);
    report("chain", file, bytes, chain.join(" -> "));
  }
  return { ok: findings.length === 0, checked, findings };
}
