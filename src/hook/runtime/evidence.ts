import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { EvidenceRule } from "../../cli/config.ts";
import type { VerifyInvoke } from "../../cli/verify-process.ts";
import { compilePathPatterns } from "../../plugin/utils/paths.ts";
import { VERSION } from "../../plugin/version.ts";
import { changesFingerprint, stamp } from "./fingerprints.ts";
import { HookIO, readOptional } from "./io.ts";
import { receiptCandidates, writeReceipt } from "./receipt.ts";
import { stateDirectory } from "./state.ts";

const MAX_AGE = 60 * 60_000;
const UNAVAILABLE_AGE = 5 * 60_000;

type Status = "passed" | "unavailable" | "failed";
interface Receipt {
  schema: 1;
  version: string;
  base: string;
  fingerprint: string;
  ruleHash: string;
  id: string;
  kind: string;
  completedAt: number;
  status: Status;
  artifactHash?: string;
}

interface Change {
  root: string;
  base: string;
  fingerprint: string;
}

interface EvidenceResult {
  status: Status;
  detail: string;
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function names(root: string, rule: EvidenceRule) {
  const prefix = `evidence-${hash(JSON.stringify([root, rule.id]))}`;
  return { receipt: `${prefix}.json`, artifact: `${prefix}-${rule.id}` };
}

function artifactHash(io: HookIO, file: string): string | undefined {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || !stat.size) return undefined;
  return stamp(io, file, stat)?.hash;
}

/** Include staged changes even if an unstaged edit restores the base contents. */
export function matchingEvidence(
  io: HookIO,
  root: string,
  base: string,
  rules: readonly EvidenceRule[],
): EvidenceRule[] {
  if (!rules.length) return [];
  const diff = ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z"];
  const paths = [
    io.git(root, [...diff, base, "--"]),
    io.git(root, [...diff, "--cached", base, "--"]),
    io.git(root, ["ls-files", "-z", "--others", "--exclude-standard"]),
  ]
    .join("\0")
    .split("\0")
    .filter(Boolean);
  return rules.filter(({ paths: patterns }) => paths.some(compilePathPatterns(patterns)));
}

export function checkEvidence(
  io: HookIO,
  change: Change,
  rule: EvidenceRule,
  sandbox = false,
): EvidenceResult {
  const { root, base, fingerprint } = change;
  const { receipt, artifact } = names(root, rule);
  const label = `${rule.kind} (${rule.id})`;
  const missing: EvidenceResult = {
    status: "failed",
    detail: `Missing, stale or invalid runtime evidence: ${label}.`,
  };
  try {
    const now = Date.now();
    const ruleHash = hash(JSON.stringify(rule));
    const candidates = receiptCandidates(receipt, sandbox).flatMap((file) => {
      try {
        const contents = readOptional(file);
        if (!contents) return [];
        const data = JSON.parse(contents) as Receipt | null;
        if (
          data?.schema !== 1 ||
          data.version !== VERSION ||
          !Number.isSafeInteger(data.completedAt) ||
          data.completedAt > now ||
          now - data.completedAt >= MAX_AGE ||
          data.base !== base ||
          data.fingerprint !== fingerprint ||
          data.id !== rule.id ||
          data.kind !== rule.kind ||
          data.ruleHash !== ruleHash ||
          !["passed", "failed", "unavailable"].includes(data.status)
        )
          return [];
        return [{ data, file }];
      } catch {
        // fail-open: a damaged host receipt must not hide a valid sandbox receipt.
        return [];
      }
    });
    const latest = candidates.toSorted((a, b) => b.data.completedAt - a.data.completedAt)[0];
    if (!latest) return missing;
    const { data, file } = latest;
    const age = now - data.completedAt;
    if (data.status === "unavailable" && age < UNAVAILABLE_AGE)
      return {
        status: "unavailable",
        detail: `Runtime evidence command unavailable for ${label}. Check the environment and report the gap.`,
      };
    const output = path.join(path.dirname(file), artifact);
    if (
      data.status === "passed" &&
      data.artifactHash &&
      data.artifactHash === artifactHash(io, output)
    )
      return { status: "passed", detail: `Attach ${label} from ${output}.` };
  } catch {
    // fail-open: an unreadable receipt supplies no evidence.
    return missing;
  }
  return missing;
}

/** Only an explicit local capture or an opted-in CI check can launch a producer. */
export async function captureEvidence(
  change: Change,
  rule: EvidenceRule,
  ci: boolean,
  runProcess: VerifyInvoke,
): Promise<EvidenceResult> {
  const { root, base, fingerprint } = change;
  const { receipt, artifact } = names(root, rule);
  const dir = ci ? mkdtempSync(path.join(tmpdir(), "od-harness-evidence-")) : stateDirectory();
  const temporary = path.join(dir, `capture-${randomUUID()}-${rule.id}`);
  const output = path.join(dir, artifact);
  try {
    const result = await runProcess(
      "bash",
      ["-eo", "pipefail", "-c", rule.run],
      { OD_HARNESS_EVIDENCE_FILE: temporary },
      120_000,
    );
    const io = new HookIO(10_000);
    if (changesFingerprint(io, root, base) !== fingerprint)
      return {
        status: "failed",
        detail: "The change moved during evidence collection. Rerun on the final change.",
      };
    const digest = result.code === 0 ? artifactHash(io, temporary) : undefined;
    const unavailable =
      result.problem || result.code === 69 || result.code === 126 || result.code === 127;
    const status = digest ? "passed" : unavailable ? "unavailable" : "failed";
    if (!ci) {
      if (digest) renameSync(temporary, output);
      const record: Receipt = {
        schema: 1,
        version: VERSION,
        base,
        fingerprint,
        ruleHash: hash(JSON.stringify(rule)),
        id: rule.id,
        kind: rule.kind,
        status,
        completedAt: Date.now(),
        ...(digest ? { artifactHash: digest } : {}),
      };
      writeReceipt(receipt, record);
    }
    if (digest)
      return {
        status,
        detail: ci ? "Captured fresh runtime evidence." : `Attach ${rule.kind} from ${output}.`,
      };
    const reason =
      result.code === 0
        ? "Expected a non-empty regular file at OD_HARNESS_EVIDENCE_FILE."
        : `Evidence command ${unavailable ? "unavailable" : "failed"} (${result.code ?? result.problem}). Check verify.evidence for ${rule.id}.`;
    const diagnostic = result.stderr.trim().slice(-2000);
    return { status, detail: diagnostic ? `${reason}\n${diagnostic}` : reason };
  } finally {
    rmSync(ci ? dir : temporary, { force: true, recursive: true });
  }
}

export function stopEvidence(
  io: HookIO,
  change: Change,
  rules: EvidenceRule[],
  sandbox: boolean,
): { block: boolean; notice: string } | undefined {
  let matches: EvidenceRule[];
  try {
    matches = matchingEvidence(io, change.root, change.base, rules);
  } catch {
    return {
      block: false,
      notice:
        "Runtime evidence scope is unknown because changed paths could not be matched. Stop will retry. Run od-harness verify --quick --evidence manually.",
    };
  }
  try {
    const results = matches
      .map((rule) => checkEvidence(io, change, rule, sandbox))
      .filter((result) => result.status !== "passed");
    if (!results.length) return undefined;
    return {
      block: results.some((result) => result.status === "failed"),
      notice: [
        ...results.map((result) => result.detail),
        "Run od-harness verify --quick --evidence from the worktree root and attach the resulting files.",
      ].join("\n"),
    };
  } catch {
    return {
      block: false,
      notice:
        "Runtime evidence could not be checked. Run od-harness verify --quick --evidence manually.",
    };
  }
}
