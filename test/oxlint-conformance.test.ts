// Oxlint conformance: run every RuleTester case through the real Oxlint CLI (JS plugin loaded from
// .oxlintrc.json, options passed through the config) and require the same diagnostics: count,
// rule, line, column and message. This is the regression gate for Oxlint upgrades (ADR 0001).
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import plugin from "../src/plugin/index.ts";
import { type ExpectedError, normalizeValid } from "./rules/case-helpers.ts";
import { ruleCases } from "./rules/index.ts";

const require = createRequire(import.meta.url);
const OXLINT = path.join(path.dirname(require.resolve("oxlint/package.json")), "bin/oxlint");
const PLUGIN = path.resolve(import.meta.dirname, "../src/plugin/index.ts");

interface Diagnostic {
  rule: string;
  line: number;
  column: number;
  message: string;
}

interface Job {
  rule: string;
  index: number;
  code: string;
  filename: string;
  options: unknown[];
  expected: ExpectedError[];
}

const jobs: Job[] = [];
for (const [rule, cases] of Object.entries(ruleCases)) {
  const all = [
    ...cases.valid.map((c) => ({ ...normalizeValid(c), errors: [] as ExpectedError[] })),
    ...cases.invalid.map((c) => ({ ...normalizeValid(c), errors: c.errors })),
  ];
  all.forEach((c, index) => {
    jobs.push({
      rule,
      index,
      code: c.code,
      filename: c.filename,
      options: c.options ?? [],
      expected: c.errors,
    });
  });
}

let root = "";
const results = new Map<string, Diagnostic[] | Error>();

function runOxlint(job: Job): Promise<Diagnostic[]> {
  const dir = path.join(root, job.rule, String(job.index));
  mkdirSync(path.dirname(path.join(dir, job.filename)), { recursive: true });
  writeFileSync(path.join(dir, job.filename), job.code);
  const config = {
    plugins: [],
    categories: { correctness: "off" },
    jsPlugins: [{ name: "od", specifier: PLUGIN }],
    rules: { [`od/${job.rule}`]: ["error", ...job.options] },
  };
  writeFileSync(path.join(dir, ".oxlintrc.json"), JSON.stringify(config));
  const args = [OXLINT, "-c", ".oxlintrc.json", "--disable-nested-config", "-f", "json"];
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [...args, job.filename], { cwd: dir }, (error, stdout, stderr) => {
      try {
        const parsed = JSON.parse(stdout) as {
          diagnostics: {
            code?: string;
            message: string;
            labels?: { span: { line: number; column: number } }[];
          }[];
        };
        const lines = job.code.split("\n");
        resolve(
          parsed.diagnostics.map((d) => {
            const line = d.labels?.[0]?.span.line ?? 0;
            return {
              rule: (d.code ?? "").replace(/^([\w-]+)\((.+)\)$/, "$1/$2"),
              line,
              column: utf16Column(lines[line - 1] ?? "", d.labels?.[0]?.span.column ?? 0),
              message: d.message,
            };
          }),
        );
      } catch {
        reject(new Error(`oxlint failed (${error?.message ?? "no error"}): ${stderr}${stdout}`));
      }
    });
  });
}

/**
 * Oxlint reports columns in UTF-8 bytes (native rules too: `'中'; debugger` → column 18, ESLint
 * says 17); ESLint counts UTF-16 code units. Lines agree. Convert before comparing.
 */
function utf16Column(lineText: string, byteColumn: number): number {
  const bytes = Buffer.from(lineText, "utf8").subarray(0, Math.max(0, byteColumn - 1));
  return bytes.toString("utf8").length + 1;
}

function interpolate(template: string, data: Record<string, string> | undefined): RegExp {
  const escaped = template.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = escaped.replace(/\\\{\\\{\s*(\w+)\s*\\\}\\\}/g, (_, key: string) => {
    const value = data?.[key];
    return value === undefined ? ".*" : value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  });
  return new RegExp(`^${pattern}$`, "s");
}

// One Oxlint process per RuleTester case. On a GitHub-hosted runner this takes 60-120 seconds
// (16 seconds on a 12-core laptop), so the limit leaves room for a slow runner.
beforeAll(async () => {
  root = mkdtempSync(path.join(tmpdir(), "od-harness-conformance-"));
  const queue = [...jobs];
  const workers = Array.from({ length: Math.min(8, availableParallelism()) }, async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      const key = `${job.rule}#${job.index}`;
      results.set(key, await runOxlint(job).catch((error: unknown) => error as Error));
    }
  });
  await Promise.all(workers);
}, 300_000);

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

const sortByPosition = <T extends { line: number; column: number }>(list: T[]): T[] =>
  list.toSorted((a, b) => a.line - b.line || a.column - b.column);

describe("Oxlint reports exactly what RuleTester expects", () => {
  it("covers every RuleTester case", () => {
    expect(results.size).toBe(jobs.length);
  });

  describe.each(Object.keys(ruleCases))("od/%s", (rule) => {
    const ruleJobs = jobs.filter((j) => j.rule === rule);
    it.each(ruleJobs.map((j) => [j.index, j] as const))("case %i", (_index, job) => {
      const actual = results.get(`${job.rule}#${job.index}`);
      if (actual instanceof Error) throw actual;
      const got = sortByPosition(actual ?? []);
      const want = sortByPosition(job.expected);
      expect(
        got.map((d) => ({ rule: d.rule, line: d.line, column: d.column })),
        job.code,
      ).toEqual(want.map((e) => ({ rule: `od/${job.rule}`, line: e.line, column: e.column })));
      const messages = plugin.rules[job.rule]?.meta.messages ?? {};
      want.forEach((e, i) => {
        const template = messages[e.messageId];
        expect(template, `messageId ${e.messageId}`).toBeDefined();
        expect(got[i]?.message).toMatch(interpolate(template as string, e.data));
      });
    });
  });
});
