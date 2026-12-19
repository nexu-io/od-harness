import { describe, expect, it } from "vitest";
import {
  MAX_SHELL_DEPTH,
  analyzeShellCommand,
  lexShell,
  parseShell,
} from "../../src/hook/index.ts";

/** Which `echo` arguments come from an unquoted expansion. */
const unquotedArgs = (cmd: string) =>
  analyzeShellCommand(cmd, "/repo")
    .commands.find((c) => c.name === "echo")
    ?.args.map((a) => a.unquotedExpansion === true);

describe("zero-dependency POSIX sh lexer, parser, and expander", () => {
  it("marks words that come from an unquoted expansion", () => {
    expect(unquotedArgs("echo $X $(a) `b` ${Y%z} $1 -C$X")).toEqual(Array(6).fill(true));
    expect(unquotedArgs("X='a b'; echo $X ${X:-.}")).toEqual([true, true, true]);
    expect(unquotedArgs('X=.; echo $X ""$X "a"$(b)')).toEqual([true, true, true]);
    expect(unquotedArgs('echo "$X" "$(a)" "`b`" "${Y%z}" -C"$X" $\'$Z\' <(c) plain')).toEqual(
      Array(8).fill(false),
    );
  });

  it("examines commands behind the performance timer", () => {
    const parsed = analyzeShellCommand(
      "pnpm exec od-harness perf run check --profile linux -- git status",
      "/repo",
    );
    expect(parsed.commands[0]?.name).toBe("git");
    expect(parsed.commands[0]?.args[0]?.value).toBe("status");
  });

  it.each(["$SUB run check --", "perf $ACTION check --", "perf run check $SEP"])(
    "preserves opaque checks for dynamic timer arguments %s",
    (args) => {
      const parsed = analyzeShellCommand("od-harness " + args + " git status", "/repo");
      expect(parsed.opaqueSegments.some((s) => s.reason.includes("dynamic od-harness"))).toBe(true);
    },
  );

  it("lexes ANSI-C escapes, quote concatenation, comments, and redirections", () => {
    const lexed = lexShell("$'\\x67it' p'u's\"h\" origin main # trailing comment\n");
    expect(lexed.opaque).toBe(false);
    const words = lexed.tokens.filter((t) => t.kind === "word");
    expect(words).toHaveLength(4);
    expect(words[0]?.word?.parts).toEqual([{ kind: "literal", text: "git" }]);
    expect(words[1]?.word?.parts).toEqual([{ kind: "literal", text: "push" }]);
  });

  it("parses here-docs, here-strings, control flow, subshells, and functions", () => {
    const parsed = parseShell("if true; then (cd sub && echo hi); else echo bye; fi");
    expect(parsed.opaque).toBe(false);
    expect(parsed.ast.items).toHaveLength(1);

    const hd = analyzeShellCommand("bash <<EOF\ngit push origin main\nEOF", "/repo");
    expect(hd.commands.some((c) => c.name === "git" && c.args[0]?.value === "push")).toBe(true);

    const hs = analyzeShellCommand('sh <<< "npm publish"', "/repo");
    expect(hs.commands.some((c) => c.name === "npm" && c.args[0]?.value === "publish")).toBe(true);
  });

  it("propagates static variables, isolates subshell cd, and inspects aliases and functions", () => {
    const prop = analyzeShellCommand("G=git; $G status", "/repo");
    expect(prop.commands[0]?.name).toBe("git");
    expect(prop.commands[0]?.args[0]?.value).toBe("status");

    const subCd = analyzeShellCommand(
      "(cd sub && echo a > file.txt); echo b > .oxlintrc.json",
      "/repo",
    );
    expect(subCd.writeTargets).toHaveLength(2);
    expect(subCd.writeTargets[0]?.cwd).toBe("/repo/sub");
    expect(subCd.writeTargets[1]?.cwd).toBe("/repo");

    const fn = analyzeShellCommand("danger() { npm publish; }; echo ok", "/repo");
    expect(fn.commands.some((c) => c.name === "npm")).toBe(true);

    const aliased = analyzeShellCommand("alias gp='git push'; gp origin main", "/repo");
    expect(aliased.commands.some((c) => c.name === "git" && c.args[2]?.value === "main")).toBe(
      true,
    );
  });

  it("marks excessive nesting depth and unrecognized syntax as opaque instead of throwing", () => {
    let deep = "git push origin main";
    for (let i = 0; i <= MAX_SHELL_DEPTH + 2; i++) {
      deep = `bash -c ${JSON.stringify(deep)}`;
    }
    const res = analyzeShellCommand(deep, "/repo");
    expect(res.opaqueSegments.length).toBeGreaterThan(0);

    const zsh = parseShell("cat =(echo hi)");
    expect(zsh.opaque).toBe(true);
  });

  it("unwraps wrappers and extracts nested scripts from command/process substitutions", () => {
    const wrapped = analyzeShellCommand(
      "env -i timeout 10 nice -n 5 command /usr/bin/git status",
      "/repo",
    );
    expect(wrapped.commands[0]?.name).toBe("git");
    expect(wrapped.commands[0]?.wrappers).toEqual(["env", "timeout", "nice", "command"]);

    // `command -v` is a read-only query
    const query = analyzeShellCommand("command -v git", "/repo");
    expect(query.commands).toHaveLength(0);

    const subst = analyzeShellCommand("echo $(git reset --hard) <(npm publish)", "/repo");
    expect(subst.commands.some((c) => c.name === "git")).toBe(true);
    expect(subst.commands.some((c) => c.name === "npm")).toBe(true);
  });
});
