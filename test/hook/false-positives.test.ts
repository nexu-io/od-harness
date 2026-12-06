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
    name: "tar dynamic directory from a known subdirectory is gated",
    command: 'tar -x --directory="$DEST"',
    decisions: ASK,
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
  {
    name: "inline recursive removal of a pnpm virtual-store package",
    command: program(
      "python3",
      "import shutil; shutil.rmtree('node_modules/.pnpm/@opendesignai+harness@0.4.0')",
    ),
    decisions: DENY,
  },
  {
    name: "dynamic write derived from a pnpm virtual-store path",
    command:
      'F=$(echo node_modules/.pnpm/@opendesignai+harness@0.4.0/dist/hook.mjs); echo x > "$F"',
    decisions: DENY,
  },
  ...[
    ["python3", "import os; os.chdir('.git'); open('config', 'w').write('x')"],
    ["python3", "import os; os.chdir('.github'); open('workflows/ci.yml', 'w').write('x')"],
    ["node", "process.chdir('.git'); require('fs').writeFileSync('hooks/pre-commit', 'x')"],
    ["deno eval", "Deno.chdir('.git'); Deno.writeTextFileSync('config', 'x')"],
    ["ruby", "Dir.chdir('.git') { File.write('config', 'x') }"],
  ].map(([interpreter, code]): Case => ({
    name: "relative write after changing directory in " + interpreter + " " + code,
    command:
      interpreter === "deno eval"
        ? 'deno eval "' + code + '"'
        : program(interpreter ?? "", code ?? ""),
    decisions: DENY,
  })),
  {
    name: "absolute write keeps the same destination after chdir",
    command: program("node", "process.chdir('.git'); fs.writeFileSync('/project/README.md', 'x')"),
    decisions: ALLOW,
  },
  ...[
    "from subprocess import run; run(['git', 'push', 'origin', 'main'])",
    "import os, subprocess as sp; sp.call(['git', 'push', 'origin', 'main'])",
    "from subprocess import (check_call as check, Popen); check(['git', 'push', 'origin', 'main'])",
    "from subprocess import run as start\nstart(shell=True, args='git push origin main')",
    "subprocess.check_output(shell=True, args='git push origin main')",
    "subprocess.getoutput(encoding='utf8', cmd='git push origin main')",
    "subprocess.Popen(args=['git', 'push', 'origin', 'main'])",
    "subprocess.run(('git', 'push', 'origin', 'main'))",
    "os.spawnv(os.P_WAIT, '/usr/bin/git', ['different-argv0', 'push', 'origin', 'main'])",
    "os.spawnl(os.P_WAIT, '/usr/bin/git', 'git', 'push', 'origin', 'main')",
    "os.execvp('git', ['git', 'push', 'origin', 'main'])",
    "os.execvp(args=['git', 'push', 'origin', 'main'], file='git')",
    "os.execle('/usr/bin/git', 'git', 'push', 'origin', 'main', env)",
    "from os import popen as start; start('git push origin main')",
    "os.popen(mode='r', cmd='git push origin main')",
  ].map((code): Case => ({
    name: "Python execution call " + code,
    command: program("python3", code),
    decisions: DENY,
  })),
  {
    name: "dynamic subprocess command still uses keyword fallback",
    command: program("python3", "subprocess.run(shell=True, args='git push ' + branch)"),
    decisions: ASK,
  },
  ...[
    "require 'open3'; Open3.popen3('git push origin main')",
    "Open3.popen2e('git', 'push', 'origin', 'main')",
    "Open3.capture3('git push origin main', chdir: 'output')",
    "Open3.pipeline(['git', 'status'], ['git', 'push', 'origin', 'main'])",
    "system({'A'=>'1'}, 'git push origin main')",
    "spawn({'A'=>'1'}, 'git', 'push', 'origin', 'main')",
    "exec({'A'=>'1'}, 'git push origin main')",
    "system 'git', 'push',\n 'origin', 'main'",
    "spawn 'git', 'push', 'origin', 'main'",
    "exec 'git', 'push', 'origin', 'main'",
  ].map((code): Case => ({
    name: "Ruby execution call " + code,
    command: program("ruby", code),
    decisions: DENY,
  })),
  ...["system", "exec"].map((name): Case => ({
    name: "Perl bare " + name + " with argv",
    command: program("perl", name + " 'git', 'push', 'origin', 'main'"),
    decisions: DENY,
  })),
  ...["spawn", "spawnSync"].map((name): Case => ({
    name: "Bun " + name + " with cmd as an object property",
    command: program("bun", "Bun." + name + "({'cmd': ['git', 'push', 'origin', 'main']})"),
    decisions: DENY,
  })),
  {
    name: "JavaScript regex before a process execution",
    command: program(
      "node",
      "const r = /['\\x22\\/]/; require('child_process').execSync('git push origin main')",
    ),
    decisions: DENY,
  },
  {
    name: "JavaScript regex before a protected write",
    command: program(
      "node",
      "fs.writeFileSync('README.md', 'x'); const r = /'/; fs.writeFileSync('AGENTS.md', 'y')",
    ),
    decisions: DENY,
  },
  {
    name: "JavaScript regex starts a statement after a control condition",
    command: program("node", "if (true) /'/.test('x'); execSync('git push origin main')"),
    decisions: DENY,
  },
  {
    name: "process call text inside a JavaScript regex",
    command: program(
      "node",
      "const r = /execSync\\('git push origin main'\\)/; execSync('git status')",
    ),
    decisions: ALLOW,
  },
  {
    name: "Node call through a literal property index",
    command: program("node", "require('child_process')['execSync']('git push origin main')"),
    decisions: DENY,
  },
  {
    name: "recognized spawn with a dynamic executable and recognizable argv keywords",
    command: program("node", "spawn(binary, ['push', 'origin', branch])"),
    decisions: ASK,
  },
  ...[
    "--local",
    "--loc",
    "--loca",
    "--lo",
    "--location=project",
    "-L project",
    "--g=false",
    '"$MODE"',
  ].map((flags): Case => ({
    name: "npm local or unresolved override " + flags,
    command: "npm install -g " + flags + " pkg",
    decisions: NOTICE,
  })),
  {
    name: "npm global shorthand after a local override",
    command: "npm install --local --location=project -g pkg",
    decisions: ALLOW,
  },
  ...["-C.git", "-C.github", "-C .git", "-xvC.git"].map((flags): Case => ({
    name: "protected tar destination " + flags,
    command: "tar -x " + flags + " -f a.tar",
    decisions: DENY,
  })),
  {
    name: "tar directory symlink to a protected directory",
    command: "tar -x -C config",
    decisions: DENY,
    context: { resolvePath: () => "/project/.git" },
  },
  ...["-xvC ..", "-x -vC..", '-x -C "$DEST"', '-xzC"$DEST"'].map((flags): Case => ({
    name: "tar relative root or dynamic target from a subdirectory " + flags,
    command: "tar " + flags + " -f a.tar",
    decisions: ASK,
    context: { cwd: "/project/sub" },
  })),
  {
    name: "tar clustered directory change back to repo root",
    command: "tar -x -C sub -vC .. -f a.tar",
    decisions: ASK,
  },
  {
    name: "tar clustered directory change stays outside repo",
    command: "tar -x -C /tmp -vC . -f a.tar",
    decisions: ALLOW,
  },
  {
    name: "tar archive option value contains C",
    command: "tar -xfCarchive.tar -C output",
    decisions: ALLOW,
  },
  ...[
    ["python3 -c", "from os import chdir as cd; cd('.git'); open('config', 'w').write('x')"],
    [
      "python3 -c",
      "import os; change = os.fchdir; change(fd); open('.git', 'r'); open('config', 'w')",
    ],
    ["node -e", "const { chdir: cd } = process; cd('.git'); fs.writeFileSync('config', 'x')"],
    ["node -e", "const cd = process['chdir']; cd('.git'); fs.writeFileSync('config', 'x')"],
  ].map(([interpreter, code]): Case => ({
    name: "relative write after a directory change through " + code,
    command: interpreter + ' "' + code + '"',
    decisions: DENY,
  })),
  {
    name: "ordinary chdir strings beside a literal write",
    command: program(
      "node",
      "console.log('chdir'); fs.writeFileSync('README.md', 'see AGENTS.md')",
    ),
    decisions: ALLOW,
  },
  {
    name: "JavaScript regex exec receives data",
    command: program("node", "console.log(/foo/.exec('git push origin main'))"),
    decisions: ALLOW,
  },
  ...[
    "from subprocess import *; run(['git', 'push', 'origin', 'main'])",
    "from subprocess import *; Popen(shell=True, args='git push origin main')",
    "from os import *; system('git push origin main')",
    "from os import *; execvp('git', ['other-argv0', 'push', 'origin', 'main'])",
    "from os import *; spawnl(P_WAIT, 'git', 'other-argv0', 'push', 'origin', 'main')",
  ].map((code): Case => ({
    name: "Python wildcard import execution " + code,
    command: program("python3", code),
    decisions: DENY,
  })),
  {
    name: "Python wildcard import leaves other receivers and data alone",
    command: program(
      "python3",
      "from subprocess import *; obj.run('git push origin main'); run(['git', 'status'], input='git push origin main')",
    ),
    decisions: ALLOW,
  },
  ...[
    "system(['git', 'other-argv0'], 'push', 'origin', 'main')",
    "system ['git', 'other-argv0'], 'push', 'origin', 'main'",
    "Process.spawn({'A'=>'1'}, ['git', 'other-argv0'], 'push', 'origin', 'main', chdir: '.')",
  ].map((code): Case => ({
    name: "Ruby execution with an overridden argv0 " + code,
    command: program("ruby", code),
    decisions: DENY,
  })),
  {
    name: "Ruby argv0 is separate from the command arguments",
    command: program("ruby", "system(['git', 'push'], 'origin', 'main')"),
    decisions: ALLOW,
  },
  ...["if (true) { } ", "foo()\n"].map((prefix): Case => ({
    name: "JavaScript regex pair after " + JSON.stringify(prefix),
    command: program(
      "node",
      prefix +
        "/'/.test('a'); require('child_process').execSync('git push origin main'); /'/.test('b')",
    ),
    decisions: DENY,
  })),
  {
    name: "JavaScript regex with flags after a control block",
    command: program("node", "if (false) {} /'/g.exec('git push origin main')"),
    decisions: ALLOW,
  },
  {
    name: "JavaScript division continues across a newline",
    command: program("node", "const x = 10\n / Number(execSync('git push origin main')) / 2"),
    decisions: DENY,
  },
  {
    name: "JavaScript division follows an object literal",
    command: program("node", "const x = {} / Number(execSync('git push origin main')) / 2"),
    decisions: DENY,
  },
  {
    name: "tar earlier protected destination with a member",
    command: "tar -xf a.tar -C .git config -C /tmp",
    decisions: DENY,
  },
  {
    name: "tar member before a directory option uses the working directory",
    command: "tar -xf a.tar package.json --directory=/tmp",
    decisions: ASK,
  },
  {
    name: "tar unresolved directory stays gated with a later absolute destination",
    command: 'tar -xf a.tar -C "$DEST" entry -C /tmp',
    decisions: ASK,
  },
  {
    name: "tar checks destinations of members and the final destination",
    command: "tar xCf output a.tar entry --directory=/project/.git -- config",
    decisions: DENY,
  },
  {
    name: "tar consecutive directory changes before any member",
    command: "tar -xf a.tar -C . -C /tmp entry",
    decisions: ALLOW,
  },
  ...(
    [
      ["--after-date", "2025-01-01"],
      ["--block-size", "20"],
      ["--blocking-factor", "20"],
      ["--checkpoint-action", "echo"],
      ["--exclude", "foo"],
      ["--exclude-from", "exclude.txt"],
      ["--exclude-ignore", ".ignore"],
      ["--exclude-ignore-recursive", ".ignore"],
      ["--exclude-tag", "CACHE.TAG"],
      ["--exclude-tag-all", "CACHE.TAG"],
      ["--exclude-tag-under", "CACHE.TAG"],
      ["--file", "a.tar"],
      ["--format", "pax"],
      ["--gid", "1000"],
      ["--gname", "staff"],
      ["--group", "staff"],
      ["--group-map", "groups.txt"],
      ["--hole-detection", "seek"],
      ["--include", "entry"],
      ["--index-file", "/tmp/tar-index.txt"],
      ["--info-script", "report.sh"],
      ["--label", "archive"],
      ["--level", "0"],
      ["--listed-incremental", "snapshot"],
      ["--mode", "u+rw"],
      ["--mtime", "2025-01-01"],
      ["--new-volume-script", "report.sh"],
      ["--newer", "2025-01-01"],
      ["--newer-ctime", "2025-01-01"],
      ["--newer-ctime-than", "reference"],
      ["--newer-mtime", "2025-01-01"],
      ["--newer-mtime-than", "reference"],
      ["--newer-than", "reference"],
      ["--no-quote-chars", "a"],
      ["--older", "2025-01-01"],
      ["--older-ctime", "2025-01-01"],
      ["--older-ctime-than", "reference"],
      ["--older-mtime", "2025-01-01"],
      ["--older-mtime-than", "reference"],
      ["--older-than", "reference"],
      ["--options", "!read_concatenated_archives"],
      ["--owner", "user"],
      ["--owner-map", "owners.txt"],
      ["--passphrase", "example"],
      ["--pax-option", "delete=mtime"],
      ["--quote-chars", "a"],
      ["--quoting-style", "literal"],
      ["--record-size", "10240"],
      ["--rmt-command", "rmt"],
      ["--rsh-command", "ssh"],
      ["--sort", "name"],
      ["--sparse-version", "1.0"],
      ["--strip-components", "1"],
      ["--suffix", ".bak"],
      ["--tape-length", "128"],
      ["--to-command", "cat"],
      ["--transform", "s/a/b/"],
      ["--uid", "1000"],
      ["--uname", "user"],
      ["--use-compress-program", "gzip"],
      ["--volno-file", "volume.txt"],
      ["--warning", "no-unknown-keyword"],
      ["--xattrs-exclude", "'user.*'"],
      ["--xattrs-include", "'user.*'"],
      ["--xform", "s/a/b/"],
      ["-b", "20"],
      ["-f", "a.tar"],
      ["-F", "report.sh"],
      ["-g", "snapshot"],
      ["-H", "pax"],
      ["-I", "gzip"],
      ["-L", "128"],
      ["-N", "2025-01-01"],
      ["-s", "'/a/b/'"],
      ["-V", "archive"],
      ["-X", "exclude.txt"],
    ] as const
  ).flatMap(([flag, value]) =>
    [`${flag} ${value}`, `${flag}${flag.startsWith("--") ? "=" : ""}${value}`].flatMap((option) =>
      [`tar -xf a.tar ${option} -C output`, `tar -xf a.tar -C output ${option}`].map(
        (command): Case => ({ name: command, command, decisions: ALLOW }),
      ),
    ),
  ),
  ...["-C", "--directory", "--cd"].flatMap((flag) =>
    [`${flag} output`, `${flag}${flag.startsWith("--") ? "=" : ""}output`].flatMap((option) =>
      [`tar -x ${option} -f a.tar`, `tar -xf a.tar ${option}`].map((command): Case => ({
        name: command,
        command,
        decisions: ALLOW,
      })),
    ),
  ),
  ...["-T", "--files-from", "--add-file"].flatMap((flag) =>
    [`${flag} entry`, `${flag}${flag.startsWith("--") ? "=" : ""}entry`].flatMap((option) => [
      { name: option + " before -C", command: `tar -xf a.tar ${option} -C output`, decisions: ASK },
      {
        name: option + " after -C",
        command: `tar -xf a.tar -C output ${option}`,
        decisions: ALLOW,
      },
    ]),
  ),
  ...["-K entry", "-Kentry", "--starting-file entry", "--starting-file=entry"].flatMap((option) =>
    [`tar -xf a.tar ${option} -C output`, `tar -xf a.tar -C output ${option}`].map(
      (command): Case => ({ name: command, command, decisions: ASK }),
    ),
  ),
  ...["-sx -f a.tar", "-xsf a.tar", "xsf a.tar"].map((flags): Case => ({
    name: "tar GNU preserve-order with an ordinary member " + flags,
    command: `tar ${flags} entry -C output`,
    decisions: ASK,
  })),
  ...["--unknown-option", "-Y", "--backup", "--checkpoint", "--occurrence"].map((flag): Case => ({
    name: "tar conservatively tracks the word after " + flag,
    command: `tar -xf a.tar ${flag} entry -C /tmp`,
    decisions: ASK,
  })),
  {
    name: "tar BSD substitution mixed with old-style options",
    command: "tar xsf '|a|b|g' a.tar -C output",
    decisions: ALLOW,
  },
  {
    name: "tar substitution does not swallow a subsequent directory flag",
    command: "tar -xf a.tar -s -C .git",
    decisions: DENY,
  },
  {
    name: "tar option values do not hide an earlier protected member destination",
    command: "tar -xf a.tar -C .git --exclude foo entry -C /tmp",
    decisions: DENY,
  },
  {
    name: "tar dynamic attached and separate long option values",
    command: 'tar -xf a.tar --exclude="$PATTERN" --strip-components "$COUNT" -C output',
    decisions: ALLOW,
  },
  {
    name: "tar explicit optional value before a directory change",
    command: "tar -xf a.tar --checkpoint=1 -C output",
    decisions: ALLOW,
  },
  ...[
    "with open('README.md', 'w') as f: f.write('see AGENTS.md')",
    "with open('README.md', 'w') as f:\n    f.write('see AGENTS.md')\n    f.writelines(['package.json'])",
  ].map((code): Case => ({
    name: "Python context manager writes protected filenames as data " + JSON.stringify(code),
    command: program("python3", code),
    decisions: ALLOW,
  })),
  ...[
    "with open(path, 'w') as f: f.write('see AGENTS.md')",
    "open = get_opener()\nwith open('README.md', 'w') as f: f.write('see AGENTS.md')",
    "with open('README.md', **options) as f: f.write('see AGENTS.md')",
    "with open('README.md', 'w', opener=custom) as f: f.write('see AGENTS.md')",
    "with open('AGENTS.md', 'w') as f: f.write('text')",
    "with open('README.md', 'w') as f: f.write('see AGENTS.md'); obj.f.write('text')",
    "with open('README.md', 'w') as f: f = get_file(); f.write('see AGENTS.md')",
    "with open('README.md', 'w') as f: f.write('see AGENTS.md'); open(path, 'w').write('text')",
  ].map((code): Case => ({
    name: "Python context manager keeps protected or unresolved writes gated " + code,
    command: program("python3", code),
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
