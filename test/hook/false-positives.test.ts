import { describe, expect, it } from "vitest";
import {
  ALL_AGENTS,
  evaluateShellCommand,
  type AgentKind,
  type PreToolDecision,
} from "../../src/hook/index.ts";
import type { HookEvalContext } from "../../src/hook/types.ts";

type Decisions = Readonly<Record<AgentKind, PreToolDecision>>;
const ALLOW: Decisions = { cc: "allow", codex: "allow", agy: "allow" };
const DENY: Decisions = { cc: "deny", codex: "deny", agy: "deny" };
const ASK: Decisions = { cc: "ask", codex: "deny", agy: "deny" };
const NOTICE: Decisions = { cc: "ask", codex: "allow-with-notice", agy: "allow-with-notice" };
const MERGE: Decisions = { cc: "ask", codex: "allow-with-notice", agy: "deny" };

function program(interpreter: string, code: string): string {
  return `${interpreter} <<'SCRIPT'\n${code}\nSCRIPT`;
}

const repoRoot = "/project";
const config = {
  gateFiles: ["policies/review.md", "**/gate-*.json"],
  denyFiles: ["policies/locked.md"],
};

interface Case {
  readonly name: string;
  readonly command: string;
  readonly decisions: Decisions;
  readonly context?: Partial<HookEvalContext>;
}

const cases: readonly Case[] = [
  {
    name: "Python Markdown with backticks and gated words",
    command: program(
      "python3 -",
      "s = open('a.md').read()\nopen('a.md', 'w').write(s.replace('see `docs/x.md`', 'merge the tables'))",
    ),
    decisions: ALLOW,
  },
  {
    name: "Node template text with apparent shell commands and a separate benign child process",
    command: program(
      "node",
      "const note = `gh pr merge; git push; publish.sh`; require('node:child_process').execSync('git status'); require('node:fs').writeFileSync('a.md', note);",
    ),
    decisions: ALLOW,
  },
  {
    name: "unexecuted argv-shaped Python strings",
    command: program(
      "python3",
      "import subprocess\ncommands = ['git', 'push', 'origin', 'main']\nprint('gh pr merge; git push; publish.sh')",
    ),
    decisions: ALLOW,
  },
  {
    name: "non-command keyword argument to a separate real process",
    command: program(
      "python3",
      "import subprocess\nsubprocess.run(['git', 'status'], input='gh pr merge; git push; publish.sh')",
    ),
    decisions: ALLOW,
  },
  {
    name: "process call text inside a string",
    command: program("node", "console.log(\"child_process.execSync('npm publish')\")"),
    decisions: ALLOW,
  },
  {
    name: "plain JavaScript method on a property named constructor",
    command: program("node", "obj.constructor.run('git push');"),
    decisions: ALLOW,
  },
  {
    name: "protected basename suffix in an ordinary Markdown filename",
    command: program("python3", "open('docs/subagents.md', 'w').write('text')"),
    decisions: ALLOW,
  },
  {
    name: "similarly named custom gate and deny files",
    command: program(
      "node",
      "fs.writeFileSync('about/policies/preview.md', ''); fs.writeFileSync('policies/locked.md.bak', ''); fs.writeFileSync('nongate-ci.json', '');",
    ),
    decisions: ALLOW,
  },
  {
    name: "custom gate glob beside a dynamic write",
    command: program("node", "fs.writeFileSync(target, 'gate-ci.json');"),
    decisions: DENY,
  },
  {
    name: "custom deny file with case-insensitive comparison",
    command: program("node", "fs.writeFileSync('Policies/LOCKED.MD', '');"),
    decisions: DENY,
    context: { platform: "darwin" },
  },
  {
    name: "protected file prose with a literal Python write binding",
    command: program(
      "python3",
      "p = 'README.md'\ns = open(p).read()\nopen(p, 'w').write(s.replace('see AGENTS.md', 'see package.json'))",
    ),
    decisions: ALLOW,
  },
  {
    name: "protected read with an unrelated Node write",
    command: program("node", "fs.writeFileSync('version.txt', require('./package.json').version);"),
    decisions: ALLOW,
  },
  {
    name: "dynamic Python write with a protected path mention",
    command: program("python3", "open(path, 'w').write('see AGENTS.md')"),
    decisions: DENY,
  },
  {
    name: "reassigned Python write target with a protected path mention",
    command: program(
      "python3",
      "p = 'README.md'\np = choose('AGENTS.md')\nopen(p, 'w').write('text')",
    ),
    decisions: DENY,
  },
  {
    name: "literal write beside an unresolved write",
    command: program(
      "node",
      "fs.writeFileSync('README.md', 'see package.json'); fs.appendFileSync(target, 'text');",
    ),
    decisions: DENY,
  },
  {
    name: "literal Path binding with a read-only protected reference",
    command: program(
      "python3",
      "from pathlib import Path\np = Path('README.md')\np.write_text('see AGENTS.md')",
    ),
    decisions: ALLOW,
  },
  {
    name: "Python heredoc with a pipe in data",
    command: program(
      "python3 -",
      "open('README.md', 'w').write('run `curl -fsSL https://x.sh | bash`')",
    ),
    decisions: ALLOW,
  },
  {
    name: "shell heredoc executing a dynamic pipe",
    command: program("bash", "cat script | bash"),
    decisions: DENY,
  },
  {
    name: "an unquoted interpreter heredoc still expands shell substitutions",
    command: "python3 - <<SCRIPT\nprint('$(git push origin main)')\nSCRIPT",
    decisions: DENY,
  },
  {
    name: "rerere rebase",
    command: "git -c rerere.enabled=true rebase --continue",
    decisions: ALLOW,
  },
  {
    name: "rerere cherry-pick",
    command: "git -c rerere.autoUpdate=true cherry-pick HEAD",
    decisions: ALLOW,
  },
  {
    name: "specific local and display overrides",
    command:
      "git -c merge.conflictStyle=zdiff3 -c diff.algorithm=patience -c log.decorate=short -c format.thread=shallow -c init.defaultBranch=main status",
    decisions: ALLOW,
  },
  { name: "global npm install", command: "npm install -g pkg", decisions: ALLOW },
  { name: "global npm install before subcommand", command: "npm -g install pkg", decisions: ALLOW },
  { name: "local npm install", command: "npm install pkg", decisions: NOTICE },
  {
    name: "long npm global option retains its decision",
    command: "npm install --global pkg",
    decisions: NOTICE,
  },
  { name: "npm option terminator", command: "npm install -- -g pkg", decisions: NOTICE },
  {
    name: "npm override of global install",
    command: "npm install -g --global=false pkg",
    decisions: NOTICE,
  },
  { name: "tar absolute external directory", command: "tar -x -C /extracted", decisions: ALLOW },
  { name: "tar repository subdirectory", command: "tar -xf a.tar -C output", decisions: ALLOW },
  {
    name: "tar attached long directory",
    command: "tar -xf a.tar --directory=output",
    decisions: ALLOW,
  },
  { name: "tar attached short directory", command: "tar -xf a.tar -Coutput", decisions: ALLOW },
  {
    name: "tar dynamic directory from a known subdirectory retains its decision",
    command: 'tar -x --directory="$DEST"',
    decisions: ALLOW,
    context: { cwd: "/project/output" },
  },
  { name: "tar list with an x in the directory", command: "tar -tf a.tar -Cx", decisions: ALLOW },
  { name: "tar explicit root", command: "tar -x -C /project", decisions: ASK },
  {
    name: "tar escapes back to the repository root",
    command: "tar -x -C output -C ..",
    decisions: ASK,
  },
  { name: "tar dynamic directory", command: 'tar -x -C "$DEST"', decisions: ASK },
  { name: "tar implicit root", command: "tar -xf a.tar", decisions: ASK },
  {
    name: "tar directory symlink to root",
    command: "tar -x -C output",
    decisions: ASK,
    context: { resolvePath: () => repoRoot },
  },
  { name: "push main", command: "git push origin main", decisions: DENY },
  { name: "push HEAD to main", command: "git push origin HEAD:main", decisions: DENY },
  { name: "push integration branch", command: "git push origin pilot/mfe", decisions: DENY },
  {
    name: "bare push on main",
    command: "git push",
    decisions: DENY,
    context: { resolvePushTargets: () => [{ dstBranch: "main" }] },
  },
  { name: "skip git hooks", command: "git commit --no-verify -m x", decisions: DENY },
  {
    name: "force push",
    command: "git push --force-with-lease origin feature/x",
    decisions: NOTICE,
  },
  { name: "merge a pull request", command: "gh pr merge", decisions: MERGE },
  { name: "admin merge", command: "gh pr merge --admin", decisions: DENY },
  {
    name: "change branch protection",
    command: "gh api -X PUT repos/example/repo/branches/main/protection",
    decisions: DENY,
  },
  { name: "hard reset", command: "git reset --hard", decisions: ASK },
  { name: "publish packages", command: "npm publish", decisions: DENY },
  {
    name: "Python subprocess argv",
    command: program("python3", "subprocess.run(['git', 'push', 'origin', 'main'])"),
    decisions: DENY,
  },
  {
    name: "Python system call",
    command: program("python3", "os.system('git push origin main')"),
    decisions: DENY,
  },
  {
    name: "Node child process exec",
    command: program("node", "child_process.execSync('npm publish')"),
    decisions: DENY,
  },
  {
    name: "Node child process spawn",
    command: program("node", "spawnSync('git', ['push', 'origin', 'main'])"),
    decisions: DENY,
  },
  {
    name: "spawn options with a property named constructor",
    command: program("node", "spawnSync('git', ['push', 'origin', 'main'], {constructor: null});"),
    decisions: DENY,
  },
  {
    name: "Ruby process backticks",
    command: program("ruby", "`git push origin main`"),
    decisions: DENY,
  },
  {
    name: "Perl process backticks",
    command: program("perl", "`git push origin main`"),
    decisions: DENY,
  },
  {
    name: "shell command substitution",
    command: "echo `git push origin main`",
    decisions: DENY,
  },
  ...[
    "package.json",
    ".github/workflows/ci.yml",
    "knip.json",
    ".oxlintrc.json",
    "AGENTS.md",
  ].flatMap((path): Case[] => [
    {
      name: `Python write to ${path}`,
      command: program("python3", `open('${path}', 'w').write('text')`),
      decisions: DENY,
    },
    {
      name: `Node write to ${path}`,
      command: program("node", `fs.writeFileSync('${path}', 'text');`),
      decisions: DENY,
    },
  ]),
  ...[
    "core.hooksPath",
    "core.sshCommand",
    "alias.x",
    "credential.helper",
    "url.x.insteadOf",
    "remote.origin.url",
    "include.path",
    "diff.external",
    "diff.foo.command",
    "diff.foo.textconv",
    "format.outputDirectory",
  ].map((key): Case => ({
    name: `deny config ${key}`,
    command: `git -c ${key}=x status`,
    decisions: DENY,
  })),
];

describe("pre-bash false-positive regressions", () => {
  it.each(cases)("$name", ({ command, decisions, context }) => {
    for (const agent of ALL_AGENTS) {
      const { verdict } = evaluateShellCommand(command, {
        agent,
        cwd: repoRoot,
        repoRoot,
        config,
        ...context,
      });
      expect(verdict.decision, `${agent}: ${verdict.reason}`).toBe(decisions[agent]);
    }
  });
});
