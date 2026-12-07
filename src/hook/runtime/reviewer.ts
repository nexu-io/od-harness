import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { reviewerEnv } from "../../cli/child-env.ts";
import { hunkHeader, type ReviewPatch } from "./review-diff.ts";

import { windowsStopCommand } from "./windows-command.ts";

function instructions(): string {
  const dir = path.resolve(
    import.meta.dirname,
    import.meta.filename.endsWith(".ts") ? "../../../skills" : "../skills",
    "od-pre-pr-review/references",
  );
  return ["contract-review.md", "rule-intents.md"]
    .map((name) => readFileSync(path.join(dir, name), "utf8"))
    .join("\n\n");
}

function inHunk(patch: ReviewPatch, line: number): boolean {
  for (const record of patch.diff.split("\n")) {
    const match = hunkHeader.exec(record);
    if (!match) continue;
    const within = (start: string, count: string | undefined) =>
      line >= Number(start) && line < Number(start) + Number(count ?? 1);
    if (within(match[1]!, match[2]) || within(match[3]!, match[4])) return true;
  }
  return false;
}

// Keep terminal escapes, line separators and bidirectional overrides out of Stop text.
const unsafeText = /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u;

function findings(output: string, patches: readonly ReviewPatch[]): string[] {
  const invalid = new Error("Reviewer returned an invalid verdict.");
  let verdict: unknown;
  try {
    const { is_error, result } = JSON.parse(output) as { is_error?: boolean; result?: string };
    if (is_error !== false || typeof result !== "string") throw invalid;
    verdict = JSON.parse(result.replace(/^\s*```(?:json)?\s*\n([\s\S]*)\n```\s*$/, "$1"));
  } catch {
    throw invalid;
  }
  const rows: unknown = (verdict as { findings?: unknown } | null)?.findings;
  if (!Array.isArray(rows) || rows.length > 3) throw invalid;
  return rows.map((row: { path?: unknown; line?: unknown; reason?: unknown } | null) => {
    if (
      !row ||
      typeof row.line !== "number" ||
      !Number.isSafeInteger(row.line) ||
      row.line < 1 ||
      typeof row.path !== "string" ||
      unsafeText.test(row.path) ||
      typeof row.reason !== "string" ||
      !row.reason.trim() ||
      row.reason.length > 400 ||
      unsafeText.test(row.reason)
    )
      throw invalid;
    const { line } = row;
    const patch = patches.find((p) => p.path === row.path && inHunk(p, line));
    if (!patch) throw invalid;
    return `${patch.path}:${line} — ${row.reason.trim()}`;
  });
}

export async function runReviewer(
  scratch: string,
  patches: readonly ReviewPatch[],
  timeout: number,
): Promise<string[]> {
  const cwd = path.join(scratch, "work");
  mkdirSync(cwd, { mode: 0o700 });
  writeFileSync(path.join(scratch, "prompt.md"), instructions(), { flag: "wx", mode: 0o600 });
  const env = reviewerEnv();
  const args = [
    "-p",
    "--safe-mode",
    "--model",
    "sonnet",
    "--tools",
    "",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--output-format",
    "json",
    "--system-prompt-file",
    "../prompt.md",
  ];
  const result = await new Promise<string>((resolve, reject) => {
    const unavailable =
      "Reviewer unavailable. Check the Claude CLI, authentication and connectivity.";
    let command;
    try {
      command =
        process.platform === "win32"
          ? windowsStopCommand(cwd, "claude", args, env)
          : { executable: "claude", args };
    } catch {
      reject(new Error(unavailable));
      return;
    }
    const { executable, args: argv, ...options } = command;
    let batchTimer: NodeJS.Timeout | undefined;
    let timedOut = false;
    const child = execFile(
      executable,
      argv,
      {
        cwd,
        env,
        ...options,
        timeout: options.windowsVerbatimArguments ? 0 : timeout,
        encoding: "utf8",
        killSignal: "SIGKILL",
        maxBuffer: 64 * 1024,
        windowsHide: true,
      },
      (error, stdout) => {
        clearTimeout(batchTimer);
        if (timedOut || error?.killed) reject(new Error("Reviewer timed out or was terminated."));
        else if (error) reject(new Error(unavailable));
        else resolve(stdout);
      },
    );
    if (options.windowsVerbatimArguments && child.pid) {
      // Killing cmd.exe alone leaves the CLI it launched running after the Stop deadline.
      const pid = child.pid;
      batchTimer = setTimeout(() => {
        timedOut = true;
        child.stdout?.destroy();
        child.stderr?.destroy();
        if (child.exitCode === null && child.signalCode === null) {
          spawnSync(
            path.join(path.dirname(executable), "taskkill.exe"),
            ["/f", "/t", "/pid", String(pid)],
            {
              env,
              windowsHide: true,
              stdio: "ignore",
              timeout: 1000,
            },
          );
          child.kill("SIGKILL");
        }
      }, timeout);
    }
    child.stdin?.on("error", () => {
      // An early CLI exit can close stdin before the patch has been written.
    });
    child.stdin?.end(JSON.stringify(patches));
  });
  return findings(result, patches);
}
