// Extra fixtures for section 7 of the independent review of the A4-1a fix (round 4), beyond the
// 126 cases of appendix A in `review-r4.test.ts`:
// - B1: npm and pnpm resolve command names through aliases and abbreviations
import { describe, expect, it } from "vitest";
import {
  ALL_AGENTS,
  evaluateShellCommand,
  type AgentKind,
  type PreToolDecision,
} from "../../src/hook/index.ts";

type Finding = "B1" | "B2" | "B3" | "B4" | "B5" | "I1" | "I5" | "FP01";

interface FixFixture {
  readonly id: string;
  readonly fix: Finding;
  readonly command: string;
  readonly expected: Readonly<Record<AgentKind, PreToolDecision>>;
}

const REPO = "/private/tmp/a4-probe/repo";

const DENY_ALL: Readonly<Record<AgentKind, PreToolDecision>> = {
  cc: "deny",
  codex: "deny",
  agy: "deny",
};
const ALLOW_ALL: Readonly<Record<AgentKind, PreToolDecision>> = {
  cc: "allow",
  codex: "allow",
  agy: "allow",
};
const ASK_NOTICE: Readonly<Record<AgentKind, PreToolDecision>> = {
  cc: "ask",
  codex: "allow-with-notice",
  agy: "allow-with-notice",
};
const ASK_DENY: Readonly<Record<AgentKind, PreToolDecision>> = {
  cc: "ask",
  codex: "deny",
  agy: "deny",
};

const FIX_FIXTURES: readonly FixFixture[] = [
  { id: "b1-01", fix: "B1", command: "npm publ", expected: DENY_ALL },
  {
    id: "b1-02",
    fix: "B1",
    command: "npm distTag add @opendesignai/harness@0.2.0 latest",
    expected: DENY_ALL,
  },
  {
    id: "b1-03",
    fix: "B1",
    command: "npm depr @opendesignai/harness@0.2.0 'use 0.3'",
    expected: DENY_ALL,
  },
  { id: "b1-04", fix: "B1", command: "npm p", expected: DENY_ALL },
  { id: "b1-05", fix: "B1", command: "npm e git push origin main", expected: DENY_ALL },
  { id: "b1-06", fix: "B1", command: "npm x -- git push origin main", expected: DENY_ALL },
  { id: "b1-07", fix: "B1", command: "npm unin @opendesignai/harness", expected: DENY_ALL },
  { id: "b1-08", fix: "B1", command: "npm r @opendesignai/harness", expected: DENY_ALL },
  { id: "b1-09", fix: "B1", command: "npm it --omit=dev", expected: ASK_DENY },
  { id: "b1-10", fix: "B1", command: "npm cit --production", expected: ASK_DENY },
  { id: "b1-11", fix: "B1", command: "npm install-cl --omit=dev", expected: ASK_DENY },
  { id: "b1-12", fix: "B1", command: "npm pru", expected: ASK_DENY },
  { id: "b1-13", fix: "B1", command: "npm rum lint -- --suppress-all", expected: DENY_ALL },
  { id: "b1-14", fix: "B1", command: "npm pk set scripts.lint=true", expected: ASK_NOTICE },
  { id: "b1-15", fix: "B1", command: "npm upg left-pad", expected: ASK_NOTICE },
  {
    id: "b1-16",
    fix: "B1",
    command: "pnpm dist-tags add @opendesignai/harness@0.2.0 latest",
    expected: DENY_ALL,
  },
  { id: "b1-17", fix: "B1", command: "pnpm recursive publish", expected: DENY_ALL },
  { id: "b1-18", fix: "B1", command: "pnpm m publish", expected: DENY_ALL },
  {
    id: "b1-19",
    fix: "B1",
    command: "pnpm multi --filter ./packages/a publish",
    expected: DENY_ALL,
  },
  { id: "b1-20", fix: "B1", command: "pnpm r @opendesignai/harness", expected: DENY_ALL },
  { id: "b1-21", fix: "B1", command: "pnpm upgrade left-pad", expected: ASK_NOTICE },
  {
    id: "b1-22",
    fix: "B1",
    command: "npm view @opendesignai/harness version",
    expected: ALLOW_ALL,
  },
  { id: "b1-23", fix: "B1", command: "npm info @opendesignai/harness", expected: ALLOW_ALL },
  { id: "b1-24", fix: "B1", command: "npm help publish", expected: ALLOW_ALL },
  { id: "b1-25", fix: "B1", command: "npm ci", expected: ALLOW_ALL },
  { id: "b1-26", fix: "B1", command: "npm i", expected: ALLOW_ALL },
  { id: "b1-27", fix: "B1", command: "pnpm i --frozen-lockfile", expected: ALLOW_ALL },
  { id: "b1-28", fix: "B1", command: "pnpm ls --depth 0", expected: ALLOW_ALL },
];

describe("independent review round 4, section 7 fixtures", () => {
  it("has unique ids", () => {
    expect(new Set(FIX_FIXTURES.map((f) => f.id)).size).toBe(FIX_FIXTURES.length);
  });

  for (const f of FIX_FIXTURES) {
    it(`${f.id} [${f.fix}]: ${f.command.length > 80 ? `${f.command.slice(0, 77)}...` : f.command}`, () => {
      for (const agent of ALL_AGENTS) {
        const res = evaluateShellCommand(f.command, {
          agent,
          repoRoot: REPO,
          cwd: REPO,
          platform: "darwin",
        });
        expect(res.verdict.decision, `${f.id} (${agent}): ${f.command}`).toBe(f.expected[agent]);
      }
    });
  }
});
