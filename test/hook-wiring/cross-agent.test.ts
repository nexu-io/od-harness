// Differential test of the three agent adapters: the same tool calls, in each agent's payload
// shape, through the installed hook commands. Every agent must report the same rule, the same
// text and the same decision log record. The decision may differ only where the rule table gives
// the agents different decisions (no reliable `ask` on Codex and Antigravity).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ALL_AGENTS, type AgentKind } from "../../src/hook/types.ts";
import { CORPUS, type CorpusCase } from "./cross-agent-corpus.ts";
import { type Feedback, Fixture } from "./cross-agent-harness.ts";

const AUDIT_DECISION = {
  allow: "allow",
  deny: "deny",
  ask: "ask",
  notice: "allow-with-notice",
} as const;

describe("cross-agent pre-tool corpus", () => {
  let fixture: Fixture;
  beforeAll(() => {
    fixture = new Fixture();
  });
  afterAll(() => fixture.dispose());

  it.each(CORPUS)("$id: one rule, text and audit record on every agent", (item) => {
    const seen = ALL_AGENTS.map((agent) => ({ agent, ...fixture.observe(agent, item) }));
    for (const { agent, decision, audit } of seen) {
      const expected = item.expect[agent];
      expect({ agent, decision }).toEqual({ agent, decision: expected });
      expect(audit).toMatchObject({ ruleId: item.rule, decision: AUDIT_DECISION[expected] });
    }
    const [first, ...rest] = seen;
    for (const other of rest) {
      expect(other.text, other.agent).toBe(first?.text);
      expect({ ...other.audit, decision: null }, other.agent).toEqual({
        ...first?.audit,
        decision: null,
      });
    }
  });
});

function across(run: (fixture: Fixture, agent: AgentKind) => Feedback[]): Feedback[][] {
  return ALL_AGENTS.map((agent) => {
    const fixture = new Fixture();
    try {
      return run(fixture, agent);
    } finally {
      fixture.dispose();
    }
  });
}

function expectSame(results: Feedback[][], decisions: Feedback["decision"][]): void {
  const [first, ...rest] = results;
  expect(first?.map(({ decision }) => decision)).toEqual(decisions);
  for (const [index, other] of rest.entries()) expect(other, ALL_AGENTS[index + 1]).toEqual(first);
}

describe("cross-agent post-tool and Stop sequences", () => {
  it("reports a protected file a shell call changed, then blocks Stop once", () => {
    const call: CorpusCase = {
      id: "seq-shell",
      rule: "allow",
      expect: { cc: "allow", codex: "allow", agy: "allow" },
      command: "node script.mjs",
    };
    const results = across((fixture, agent) => {
      fixture.observe(agent, call);
      fixture.write("oxlint-suppressions.json", '{"changed":true}\n');
      return [fixture.after(agent, call), fixture.stop(agent, false), fixture.stop(agent, true)];
    });
    expectSame(results, ["notice", "block", "notice"]);
    expect(results[0]?.[0]?.text).toContain("oxlint-suppressions.json");
  });

  it("returns the same lint finding after an edit", () => {
    const call: CorpusCase = {
      id: "seq-lint",
      rule: "allow",
      expect: { cc: "allow", codex: "allow", agy: "allow" },
      file: "src/example.ts",
      edit: { kind: "replace", old: "1", new: "2" },
    };
    const results = across((fixture, agent) => {
      fixture.observe(agent, call);
      fixture.write("src/example.ts", "console.log(1);\n");
      return [fixture.after(agent, call)];
    });
    expectSame(results, ["notice"]);
    expect(results[0]?.[0]?.text).toContain("no-console");
  });

  it("blocks Stop with the same failing check and then lets it finish", () => {
    const call: CorpusCase = {
      id: "seq-stop",
      rule: "allow",
      expect: { cc: "allow", codex: "allow", agy: "allow" },
      file: "src/example.ts",
      edit: { kind: "replace", old: "1", new: "2" },
    };
    const results = across((fixture, agent) => {
      fixture.write(
        ".harness/config.json",
        JSON.stringify({
          hooks: {
            stopCommand: [process.execPath, "-e", "console.log('check failed');process.exit(1)"],
          },
        }),
      );
      fixture.git("commit", "-qam", "stop command");
      fixture.git("update-ref", "refs/remotes/origin/main", "HEAD");
      fixture.observe(agent, call);
      fixture.write("src/example.ts", "export const value = 2;\n");
      fixture.after(agent, call);
      return [
        fixture.stop(agent, false),
        fixture.stop(agent, true),
        // A new prompt starts a new round, but the same findings are not blocked twice.
        fixture.stop(agent, false, "r2"),
      ];
    });
    expectSame(results, ["block", "notice", "notice"]);
    expect(results[0]?.[0]?.text).toContain("check failed");
  });
});

describe("cross-agent malformed payloads", () => {
  it("denies an edit whose payload has an empty working directory on every agent", () => {
    const fixture = new Fixture();
    try {
      const item: CorpusCase = {
        id: "empty-cwd",
        rule: "hook-error",
        expect: { cc: "deny", codex: "deny", agy: "deny" },
        file: "oxlint-suppressions.json",
        edit: { kind: "replace", old: "{}", new: "[]" },
      };
      for (const agent of ALL_AGENTS) {
        const seen = fixture.observeWith(agent, item, { cwd: "" });
        expect(seen.decision, agent).toBe("deny");
        expect(seen.text, agent).toContain("missing 'cwd'");
        expect(seen.audit, agent).toMatchObject({ ruleId: "hook-error", decision: "deny" });
      }
    } finally {
      fixture.dispose();
    }
  });
});
