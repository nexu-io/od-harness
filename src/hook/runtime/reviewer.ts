import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { childEnv } from "../../cli/child-env.ts";
import type { ReviewPatch } from "./review-diff.ts";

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
  for (const match of patch.diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    const within = (start: string, count: string | undefined) =>
      line >= Number(start) && line < Number(start) + Number(count ?? 1);
    if (within(match[1]!, match[2]) || within(match[3]!, match[4])) return true;
  }
  return false;
}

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
      typeof row.reason !== "string" ||
      !row.reason.trim() ||
      row.reason.length > 1000 ||
      /[\x00-\x1f\x7f]/.test(row.reason)
    )
      throw invalid;
    const { line } = row;
    const patch = patches.find((p) => p.path === row.path && inHunk(p, line));
    if (!patch) throw invalid;
    return `${patch.path}:${line} — ${row.reason.trim()}`;
  });
}

export async function runReviewer(
  cwd: string,
  patches: readonly ReviewPatch[],
  timeout: number,
): Promise<string[]> {
  const env = childEnv({});
  delete env.CLAUDECODE;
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
    "--system-prompt",
    instructions(),
  ];
  const result = await new Promise<string>((resolve, reject) => {
    const child = execFile(
      "claude",
      args,
      {
        cwd,
        env,
        timeout,
        encoding: "utf8",
        killSignal: "SIGKILL",
        maxBuffer: 64 * 1024,
        windowsHide: true,
      },
      (error, stdout) => {
        if (!error) resolve(stdout);
        else if (error.killed) reject(new Error("Reviewer timed out or was terminated."));
        else
          reject(
            new Error(
              "Reviewer unavailable. Check the Claude CLI, authentication and connectivity.",
            ),
          );
      },
    );
    child.stdin?.on("error", () => {
      // An early CLI exit can close stdin before the patch has been written.
    });
    child.stdin?.end(JSON.stringify(patches));
  });
  return findings(result, patches);
}
