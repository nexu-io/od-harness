import { createHash, randomUUID } from "node:crypto";
import { realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { verifyBase } from "../../cli/verify-config.ts";
import { parseVerifyArgs, verifyOptions, type LocalVerifyMode } from "../../cli/verify-options.ts";
import { VERSION } from "../../plugin/version.ts";
import { record } from "../../cli/agent-project.ts";
import { parseJsonManifest } from "./installed.ts";
import { changesFingerprint } from "./fingerprints.ts";
import { HookIO, readOptional } from "./io.ts";
import { sandboxTempDirectories, stateDirectory } from "./state.ts";

const RECEIPT_BUDGET_MS = 2_000;
const SKIP = "lint-scope";

interface VerifySnapshot {
  root: string;
  base: string;
  fingerprint: string | null;
  mode: LocalVerifyMode;
  skipLintScope: boolean;
}

interface VerifyReceipt {
  schema: 1;
  base: string;
  fingerprint: string | null;
  version: string;
  mode: LocalVerifyMode;
  skipped: string[];
  exitCode: number;
  completedAt: number;
}

interface LocalStopVerify {
  mode: LocalVerifyMode;
  base: string | undefined;
  skipLintScope: boolean;
}

function receiptName(root: string): string {
  return `verify-${createHash("sha256").update(root).digest("hex")}.json`;
}

export function writeReceipt(name: string, receipt: object): void {
  const file = path.join(stateDirectory(), name);
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(receipt), { flag: "wx", mode: 0o600 });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/**
 * The host receipt, then, for a Claude Code session with the sandbox preset on, receipts written
 * by a verify inside the sandbox.
 */
export function receiptCandidates(name: string, sandbox: boolean): string[] {
  const files = [path.join(stateDirectory(false), name)];
  for (const temp of sandbox ? sandboxTempDirectories() : []) {
    try {
      files.push(path.join(stateDirectory(false, temp), name));
    } catch {
      // fail-open: A missing or unsafe sandbox directory holds no usable receipt.
    }
  }
  return [...new Set(files)];
}

export function snapshotForVerifyReceipt(
  cwd: string,
  base: string,
  mode: LocalVerifyMode,
  skipLintScope: boolean,
): VerifySnapshot | undefined {
  try {
    const io = new HookIO(RECEIPT_BUDGET_MS);
    const top = io.git(cwd, ["rev-parse", "--show-toplevel"]);
    if (top === null) return undefined;
    const root = realpathSync.native(top.replace(/\r?\n$/, ""));
    // A verify from a subdirectory can run a narrower set of checks than Stop.
    if (root !== realpathSync.native(cwd)) return undefined;
    return { root, base, mode, skipLintScope, fingerprint: changesFingerprint(io, root, base) };
  } catch {
    // fail-open: Receipts are optional, even when a fingerprint cannot be taken.
    return undefined;
  }
}

export function writeVerifyReceipt(snapshot: VerifySnapshot, exitCode: number): void {
  const { root, base, fingerprint, mode, skipLintScope } = snapshot;
  try {
    const io = new HookIO(RECEIPT_BUDGET_MS);
    if (changesFingerprint(io, root, base) !== fingerprint) return;
    const receipt: VerifyReceipt = {
      schema: 1,
      base,
      fingerprint,
      version: VERSION,
      mode,
      skipped: skipLintScope ? [SKIP] : [],
      exitCode,
      completedAt: Date.now(),
    };
    writeReceipt(receiptName(root), receipt);
  } catch {
    // fail-open: Receipt storage and fingerprinting cannot change the verify exit code.
  }
}

function packageVerifyCommand(root: string): string[] {
  const contents = readOptional(path.join(root, "package.json"));
  if (contents === undefined) return [];
  const scripts = record(parseJsonManifest(contents)["scripts"]);
  const script = scripts?.verify;
  if (
    typeof script !== "string" ||
    scripts?.preverify !== undefined ||
    scripts?.postverify !== undefined
  ) {
    return [];
  }
  // Accept literal words only. Shell expansions, operators and other commands go through Stop.
  const words = script.split(/[ \t]+/).filter(Boolean);
  if (
    !words.every((word) =>
      /^(?:[\w./@:^=+,-][\w./@:^=+,~-]*|'[\w./@:^=+,~-]+'|"[\w./@:^=+,~-]+")$/.test(word),
    )
  ) {
    return [];
  }
  return words.map((word) =>
    word.startsWith('"') || word.startsWith("'") ? word.slice(1, -1) : word,
  );
}

export function localStopVerify(
  root: string,
  command: readonly string[],
): LocalStopVerify | undefined {
  try {
    const [bin, sub, third] = command;
    let argv = command;
    if ((bin === "pnpm" && sub === "exec") || (bin === "npx" && sub === "--no-install")) {
      argv = command.slice(2);
    } else if (
      bin === "pnpm" &&
      ((sub === "verify" && command.length === 2) ||
        (sub === "run" && third === "verify" && command.length === 3))
    ) {
      argv = packageVerifyCommand(root);
    }
    if (argv[0] !== "od-harness" || argv[1] !== "verify") return undefined;
    const values = parseVerifyArgs(argv.slice(2));
    if (values.help || values.evidence) return undefined;
    const options = verifyOptions(values);
    if (options.mode === "ci") return undefined;
    return { mode: options.mode, base: options.base, skipLintScope: options.skipLintScope };
  } catch {
    // fail-open: An ambiguous or invalid command must be executed as configured.
    return undefined;
  }
}

export function canReuseVerifyReceipt(
  io: HookIO,
  root: string,
  command: readonly string[],
  stopBase: string,
  fingerprint: string,
  sandbox = false,
): boolean {
  const options = localStopVerify(root, command);
  if (!options) return false;
  try {
    const receipt = receiptCandidates(receiptName(root), sandbox)
      .map((file) => {
        try {
          const contents = readOptional(file);
          return contents === undefined
            ? null
            : (JSON.parse(contents) as Partial<VerifyReceipt> | null);
        } catch {
          // fail-open: an unreadable or corrupt receipt only means Stop runs its check.
          return null;
        }
      })
      .reduce<Partial<VerifyReceipt> | null>(
        (newest, item) =>
          item !== null && (newest === null || (item.completedAt ?? 0) > (newest.completedAt ?? 0))
            ? item
            : newest,
        null,
      );
    if (
      receipt?.schema !== 1 ||
      receipt.version !== VERSION ||
      receipt.exitCode !== 0 ||
      (receipt.mode !== "quick" && receipt.mode !== "default") ||
      (receipt.mode === "quick" && options.mode === "default") ||
      !Number.isSafeInteger(receipt.completedAt) ||
      (receipt.completedAt ?? 0) <= 0 ||
      !Array.isArray(receipt.skipped) ||
      (receipt.skipped.length !== 0 &&
        !(options.skipLintScope && receipt.skipped.length === 1 && receipt.skipped[0] === SKIP))
    ) {
      return false;
    }
    const receiptIO = new HookIO(Math.min(io.remaining(), RECEIPT_BUDGET_MS));
    // The Stop check's explicit --base can select a different merge base than Stop uses to detect changes.
    const base =
      options.base === undefined
        ? stopBase
        : verifyBase(root, options.base, undefined, undefined, receiptIO.git.bind(receiptIO));
    if (receipt.base !== base) return false;
    const current = base === stopBase ? fingerprint : changesFingerprint(receiptIO, root, base);
    return current !== null && receipt.fingerprint === current;
  } catch {
    // fail-open: Missing, malformed or unreadable receipts require the configured Stop check.
    return false;
  }
}
