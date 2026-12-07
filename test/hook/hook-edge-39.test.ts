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
