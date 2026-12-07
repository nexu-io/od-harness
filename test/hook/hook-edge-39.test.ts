import { describe, expect, it } from "vitest";
import { ALL_AGENTS, createCoreHookRegistry, dispatchHook } from "../../src/hook/index.ts";

const repoRoot = "/project";
const registry = createCoreHookRegistry();

const cases = [
  ["Python keyword mode", `python3 -c "open('README.md', mode='w')"`, "allow"],
  [
    "Python keyword mode with a protected filename in data",
    `python3 -c "open('README.md', mode='w').write('see AGENTS.md')"`,
    "allow",
  ],
  [
    "Python context manager with keyword mode",
    `python3 -c "with open('README.md', mode='w') as f: f.write('see AGENTS.md')"`,
    "allow",
  ],
  [
    "Python context manager with reordered keywords",
    `python3 -c "with open('README.md', encoding='utf-8', mode='w') as f: f.writelines(['AGENTS.md'])"`,
    "allow",
  ],
  ["Python protected file with keyword mode", `python3 -c "open('AGENTS.md', mode='w')"`, "deny"],
  [
    "Python protected context manager with keyword mode",
    `python3 -c "with open('.oxlintrc.json', mode='w') as f: f.write('x')"`,
    "deny",
  ],
  [
    "Python context manager with an unresolved mode",
    `python3 -c "with open('README.md', mode=m) as f: f.write('see AGENTS.md')"`,
    "deny",
  ],
  [
    "Python context manager with an unresolved filename",
    `python3 -c "with open(path, mode='w') as f: f.write('see AGENTS.md')"`,
    "deny",
  ],
  [
    "Python context manager with a custom opener",
    `python3 -c "with open('README.md', mode='w', opener=custom) as f: f.write('see AGENTS.md')"`,
    "deny",
  ],
  [
    "Python keyword mode with unpacked options that can specify an opener",
    `python3 -c "open('README.md', mode='w', **options).write('see AGENTS.md')"`,
    "deny",
  ],
  [
    "Python keyword mode beside a separate write",
    `python3 -c "with open('README.md', mode='w') as f: f.write('see AGENTS.md'); open(path, mode='w')"`,
    "deny",
  ],
  ...[
    `import os; os.open(path='AGENTS.md', flags=577)`,
    `import codecs; codecs.open(filename='AGENTS.md', mode=m)`,
    `import io; io.FileIO(file='AGENTS.md', mode=m)`,
    `import builtins; builtins.open(file='AGENTS.md', mode=m)`,
    `from pathlib import Path; Path('AGENTS.md').open(m)`,
    `import pathlib; pathlib.Path('AGENTS.md').open(mode=m)`,
  ].flatMap((script) =>
    ["", "open('README.md', mode='w'); "].map(
      (prefix) => [prefix + script, `python3 -c "${prefix}${script}"`, "deny"] as const,
    ),
  ),
  [
    "Python explicitly read-only Path.open beside an ordinary write",
    `python3 -c "from pathlib import Path; data = Path('AGENTS.md').open(mode='r').read(); open('README.md', mode='w').write(data)"`,
    "allow",
  ],
  ...["*rest", "**options"].map(
    (unpacked) =>
      [
        `Python positional mode with ${unpacked}`,
        `python3 -c "open('README.md', 'w', ${unpacked}).write('see AGENTS.md')"`,
        "deny",
      ] as const,
  ),
  [
    "Python context manager with positional write mode and named encoding",
    `python3 -c "with open('README.md', 'w', encoding='utf-8') as f: f.write('see AGENTS.md')"`,
    "allow",
  ],
  [
    "Python context manager with named encoding still protects a write target",
    `python3 -c "with open('AGENTS.md', 'w', encoding='utf-8') as f: f.write('x')"`,
    "deny",
  ],
  [
    "Python named encoding leaves the default read mode in effect",
    `python3 -c "data = open('AGENTS.md', encoding='utf-8').read(); open('README.md', mode='w').write(data)"`,
    "allow",
  ],
  ...["capture2", "capture2e", "capture3", "popen2", "popen2e", "popen3"].map(
    (method) =>
      [
        `Ruby Open3.${method} with an overridden argv0`,
        `ruby -e 'require "open3"; Open3.${method}(["git", "fake"], "push", "origin", "main")'`,
        "deny",
      ] as const,
  ),
  [
    "Ruby Open3 ignores argv0 when checking a benign command",
    `ruby -e 'Open3.capture3(["git", "push"], "status")'`,
    "allow",
  ],
  [
    "Ruby Open3 accepts a leading environment and trailing options alongside argv0",
    `ruby -e 'Open3.capture3({"A"=>"1"}, ["git", "fake"], "push", "origin", "main", chdir: ".")'`,
    "deny",
  ],
  ...[
    `include Open3; capture3(["git", "fake"], "push", "origin", "main")`,
    `include(::Open3); popen3 ["git", "fake"], "push", "origin", "main"`,
    `Open3::capture3(["git", "fake"], "push", "origin", "main")`,
    `Open3::popen3(["git", "fake"], "push", "origin", "main")`,
    `Open3.capture3 ["git", "fake"], "push", "origin", "main"`,
  ].map((script) => [script, `ruby -e 'require "open3"; ${script}'`, "deny"] as const),
  [
    "Ruby included Open3 ignores argv0 for a benign command without parentheses",
    `ruby -e 'require "open3"; include Open3; capture2 ["git", "push"], "status"'`,
    "allow",
  ],
  ...["Promise.resolve().catch(() => 1)", "obj.if(1)", "obj?.catch(1)"].map(
    (member) =>
      [
        `JavaScript division after ${member}`,
        `node -e "const x = ${member} / require('child_process').execSync('git push origin main') / 2"`,
        "deny",
      ] as const,
  ),
  [
    "JavaScript regex after an if condition receives command text as data",
    `node -e "if (false) /foo/g.exec('git push origin main')"`,
    "allow",
  ],
  ...[".in", ".return", "?.delete", "?.typeof"].map(
    (member) =>
      [
        `JavaScript division after keyword-named property ${member}`,
        `node -e "const x = ({ in: 1, return: 1, delete: 1, typeof: 1 })${member} / require('child_process').execSync('git push origin main') / 2"`,
        "deny",
      ] as const,
  ),
  [
    "JavaScript regex after return receives command text as data",
    `node -e "function check() { return /foo/g.exec('git push origin main') }"`,
    "allow",
  ],
  [
    "JavaScript trailing decimal point before a new if statement",
    `node -e "1.\nif (false) /foo/g.exec('git push origin main')"`,
    "allow",
  ],
  [
    "JavaScript relative write after an optional indexed directory change",
    `node -e "process?.['chdir']('.git'); require('fs').writeFileSync('hooks/pre-commit', 'x')"`,
    "deny",
  ],
  [
    "Python relative write after a directory change through __dict__",
    `python3 -c "import os; os.__dict__['chdir']('.git'); open('config', 'w').write('x')"`,
    "deny",
  ],
  ...["vars(os)['chdir']", "os.__dict__.get('chdir')"].map(
    (member) =>
      [
        `Python relative write after a directory change through ${member}`,
        `python3 -c "import os; ${member}('.git'); open('config', 'w').write('x')"`,
        "deny",
      ] as const,
  ),
  [
    "JavaScript child process through an optional subscript",
    `node -e "require('child_process')?.['execSync']('git push origin main')"`,
    "deny",
  ],
  [
    "Python command through os.__dict__",
    `python3 -c "import os; os.__dict__['system']('git push origin main')"`,
    "deny",
  ],
  [
    "Python argv through an imported subprocess module dictionary",
    `python3 -c "import subprocess as sp; sp.__dict__['run'](['git', 'push', 'origin', 'main'])"`,
    "deny",
  ],
  [
    "Python ordinary dictionary subscript remains data",
    `python3 -c "settings['system']('git push origin main')"`,
    "allow",
  ],
  [
    "Python ordinary dictionary key stays data",
    `python3 -c "print(settings['chdir']); open('README.md', 'w').write('see AGENTS.md')"`,
    "allow",
  ],
  [
    "JavaScript absolute write after an optional indexed directory change",
    `node -e "process?.['chdir']('.git'); require('fs').writeFileSync('/project/README.md', 'x')"`,
    "allow",
  ],
  ["tar ordinary repository subdirectory", "tar -xf a.tar -C output", "allow"],
  ["tar directory outside the repository", "tar -xf a.tar -C /tmp", "allow"],
  ["tar repository root", "tar -xf a.tar -C .", "gate"],
  ["tar protected subdirectory", "tar -xf a.tar -C .git", "deny"],
] as const;

describe.each(ALL_AGENTS)("issue #39 pre-bash regressions on %s", (agent) => {
  it.each(cases)("%s", async (_name, command, expected) => {
    const payload =
      agent === "agy"
        ? {
            toolCall: { id: "t1", name: "run_command", args: { CommandLine: command } },
            cwd: repoRoot,
            hookEventName: "PreToolUse",
            workspacePaths: [repoRoot],
          }
        : {
            session_id: "s",
            cwd: repoRoot,
            hook_event_name: "PreToolUse",
            tool_name: "Bash",
            tool_input: { command },
            ...(agent === "cc" ? { permission_mode: "default" } : { tool_use_id: "t1" }),
          };
    const { output } = await dispatchHook(registry, {
      agent,
      event: "pre-bash",
      rawStdin: JSON.stringify(payload),
      repoRoot,
      platform: "darwin",
    });
    expect(output.exitCode).toBe(0);
    expect(output.stderr).toBe("");
    const decision = expected === "gate" ? (agent === "cc" ? "ask" : "deny") : expected;
    if (agent === "agy") {
      expect(JSON.parse(output.stdout)).toMatchObject({ decision });
    } else if (decision === "allow") {
      expect(output.stdout).toBe("");
    } else {
      expect(output.stdout).not.toBe("");
      expect(JSON.parse(output.stdout)).toMatchObject({
        hookSpecificOutput: { permissionDecision: decision },
      });
    }
  });
});
