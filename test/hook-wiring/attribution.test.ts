import { expect, it } from "vitest";
import { ALL_AGENTS, evaluateShellCommand } from "../../src/hook/index.ts";
import { Fixture } from "./cross-agent-harness.ts";

const trailer = ["Co", "Authored", "By"].join("-") + ": ";
const credit = trailer + "Review[bot] <review@example.invalid>";
const generated = ["Generated", "with", "Claude"].join(" ");
function decision(command: string) {
  return evaluateShellCommand(command, { agent: "cc", repoRoot: "/repo", cwd: "/repo" }).verdict
    .decision;
}
it.each([
  "git commit -m 'fix' -m '%s'",
  "git commit -am'%s'",
  "git commit --message='%s'",
  "git commit --amend -m '%s'",
  "git notes --ref=ci append -m '%s'",
  "git commit -F - <<'EOF'\n%s\nEOF",
  "odc gh pr create --body '%s'",
  "git commit -m \"$(cat <<'TXT'\n%s\nTXT\n)\"",
  "git commit --${FLAG:-all} -m '%s'",
  "git commit -${FLAG:-m} '%s'",
  "gh pr create --label -- --body '%s'",
  "gh pr create --label -b --body '%s'",
  "git notes --ref -- add -m '%s'",
  "gh pr create -fb '%s'",
  "odc gh pr -R org/repo edit 4 --body '%s'",
  "gh pr create --body '> %s'",
  "gh pr create -dl -- --body '%s'",
  "gh pr create -dl -b --body '%s'",
  "gh -R org/repo pr edit 4 --body '%s'",
  "git commit -pm '%s'",
  "git commit -zm '%s'",
  "git commit -nm '%s'",
  "git notes append -em '%s'",
  "git notes append --separator='%s' -m clean",
  "git notes append --se -- -m '%s'",
  "git notes append --sep -- -m '%s'",
  "git notes append --separator -m '%s'",
  "gh pr edit 4 --title '%s'",
  "gh pr create --body='%s'",
  "env X=y bash -c 'git commit -m \"%s\"'",
  "(git notes add -m '%s')",
  "eval 'gh pr create --body \"%s\"'",
  "sh <<'END'\ngit commit -m '%s'\nEND",
])("denies credits via %s", (form) => {
  for (const text of [generated, credit, trailer + "Copilot <helper@example.invalid>"])
    expect(decision(form.replace("%s", text))).toBe("deny");
});
it.each([
  "git commit -m 'Document Copilot usage'",
  "git commit -m '" + trailer + "Jane <jane@example.invalid>'",
  "gh pr create --body 'Review generated code'",
  "git commit -m \"$(cat <<'TXT'\nfix\nTXT\n)\"",
  "git commit -m 'Generated with protoc 25.0'",
  "git notes merge -scat_sort_uniq origin/notes",
  "git commit -m '" + trailer + "Jane <jane@example.ai>'",
  "gh pr create --body 'Created by Alice for example.ai'",
  'git notes --ref="$REF" show "$SHA"',
  'git notes show "$SHA"',
  'gh pr create --base="$BASE" --title fix --body clean',
  'git notes list "$REF"',
  'git notes --ref "$REF" add -m clean',
  'git commit --author "$AUTHOR" -m fix',
  'gh pr create --base "$BASE" --title fix --body clean',
  "git notes show",
  "git log --grep='" + generated + "'",
  "git commit -F - <<'EOF'\nok\nEOF",
])("allows %s", (command) => expect(decision(command)).toBe("allow"));
it("ignores blank markers in the stateless evaluator", () => {
  expect(
    evaluateShellCommand("git commit -m fix", {
      agent: "cc",
      repoRoot: "/repo",
      cwd: "/repo",
      config: { attributionMarkers: ["", "  "] },
    }).verdict.decision,
  ).toBe("allow");
});
it("rejects ambiguous stdin and attributed trailers", () => {
  for (const form of ["cat 3", "PATH=/other cat "])
    expect(decision(`git commit -m "$(${form}<<'TXT'\nclean\nTXT\n)"`)).toBe("deny");
  expect(
    decision("git commit --trailer 'Assisted-by: " + generated.split(" ")[2] + "' -m fix"),
  ).toBe("deny");
});
it.each(ALL_AGENTS)(
  "checks files, inherited messages and repository additions in %s",
  (agent) => {
    const f = new Fixture();
    try {
      f.write(
        ".harness/config.json",
        JSON.stringify({ hooks: { attributionMarkers: ["credit: test-service"] } }),
      );
      f.write("src/msg", "title\n\n" + credit);
      f.write("ok", "fix a regression");
      f.git("commit", "--allow-empty", "-qm", generated);
      for (const [id, command, expected] of [
        ["commit", "git -C src commit -Fmsg", "deny"],
        ["amend", "git commit --amend --no-edit", "deny"],
        ["notes", "git notes add --file=src/msg", "deny"],
        ["body", "gh pr edit --body-file src/msg", "deny"],
        ["config", "gh pr create -t 'Credit: Test-Service'", "deny"],
        ["replace", "git commit --amend -F ok", "allow"],
        ["dynamic", 'git commit -m "$UNKNOWN"', "deny"],
      ] as const) {
        const result = f.observe(agent, {
          id,
          command,
          rule: "message-attribution",
          expect: { cc: expected, agy: expected, codex: expected },
        });
        expect(result.decision, id).toBe(expected);
        if (expected === "deny") expect(result.audit["ruleId"]).toBe("message-attribution");
      }
    } finally {
      f.dispose();
    }
  },
  45000,
);
