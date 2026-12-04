// AST walker: constant propagation, `cd` tracking, recursive unwrapping, and analysis (Plan 2.1.6).
import { joinPaths } from "../paths.ts";
import { scanEmbeddedCmdSubs } from "./lex-helpers.ts";
import { parseShell } from "./parser.ts";
import {
  MAX_SHELL_DEPTH,
  type AnalyzedCommand,
  type AnalyzedEnvAssignment,
  type AnalyzedWriteTarget,
  type CommandListNode,
  type CommandNode,
  type OpaqueSegment,
  type PipeToInterpreter,
  type PipelineNode,
  type ResolvedArg,
  type ShellAnalysis,
  type ShellRedirect,
  type ShellWord,
  type SimpleCommandNode,
} from "./types.ts";
import { SHELL_INTERPRETERS, extractShellCScript, unwrapCommand } from "./wrappers.ts";
import { extractCommandWriteTargets } from "./writes.ts";

interface ShellState {
  cwd: string;
  cwdUnknown: boolean;
  vars: Map<string, string | null>;
  aliases: Map<string, string>;
  exportAll: boolean;
  depth: number;
}

const SKIP_REDIRECT_TARGETS = new Set([
  "/dev/null",
  "/dev/stdout",
  "/dev/stderr",
  "/dev/stdin",
  "/dev/tty",
]);

function isWriteRedirect(redir: ShellRedirect, targetVal: string | null): boolean {
  if (
    redir.op === "<" ||
    redir.op === "<&" ||
    redir.op === "<<" ||
    redir.op === "<<-" ||
    redir.op === "<<<"
  ) {
    return false;
  }
  if (redir.op === ">&") {
    // `2>&1`, `>&2`, `>&-` duplicate or close an fd; only non-numeric targets write a file
    if (targetVal !== null && (/^\d+$/.test(targetVal) || targetVal === "-")) {
      return false;
    }
  }
  if (targetVal !== null) {
    if (SKIP_REDIRECT_TARGETS.has(targetVal) || targetVal.startsWith("/dev/fd/")) {
      return false;
    }
  }
  return true;
}

function cloneState(state: ShellState): ShellState {
  return {
    cwd: state.cwd,
    cwdUnknown: state.cwdUnknown,
    vars: new Map(state.vars),
    aliases: new Map(state.aliases),
    exportAll: state.exportAll,
    depth: state.depth,
  };
}

/** Decode simple `printf` format string when static (supports `%s`, `%%`, `\n`, `\t`). */
function renderStaticPrintf(args: readonly ResolvedArg[]): string | null {
  let i = 0;
  if (args[0]?.value === "--") i = 1;
  const fmtArg = args[i];
  if (!fmtArg || !fmtArg.isStatic || fmtArg.value === null) return null;
  const rest = args.slice(i + 1);
  if (!rest.every((a) => a.isStatic && a.value !== null)) return null;

  const fmt = fmtArg.value.replaceAll("\\n", "\n").replaceAll("\\t", "\t");
  let argIdx = 0;
  let out = "";
  for (let p = 0; p < fmt.length; p++) {
    const ch = fmt[p] ?? "";
    if (ch === "%" && p + 1 < fmt.length) {
      const spec = fmt[p + 1] ?? "";
      if (spec === "%") {
        out += "%";
        p++;
        continue;
      }
      if (spec === "s" || spec === "b") {
        out += rest[argIdx]?.value ?? "";
        argIdx++;
        p++;
        continue;
      }
      return null;
    }
    out += ch;
  }
  return out;
}

function extractStaticEchoOrPrintf(cmd: SimpleCommandNode, state: ShellState): string | null {
  if (cmd.words.length === 0) return null;
  const resolved = cmd.words.map((w) => resolveWordStaticOnly(w, state));
  const head = resolved[0];
  if (!head || !head.isStatic || head.value === null) return null;
  const rest = resolved.slice(1);
  if (head.value === "echo") {
    let i = 0;
    while (
      i < rest.length &&
      (rest[i]?.value === "-n" || rest[i]?.value === "-e" || rest[i]?.value === "-E")
    ) {
      i++;
    }
    const payload = rest.slice(i);
    if (!payload.every((a) => a.isStatic && a.value !== null)) return null;
    return payload.map((a) => a.value ?? "").join(" ");
  }
  if (head.value === "printf") {
    return renderStaticPrintf(rest);
  }
  return null;
}

function resolveWordStaticOnly(word: ShellWord, state: ShellState): ResolvedArg {
  let text = "";
  let isStatic = true;
  for (const part of word.parts) {
    if (part.kind === "literal") {
      text += part.text;
    } else if (part.kind === "var") {
      const bound = state.vars.get(part.name);
      if (bound !== undefined && bound !== null) {
        text += bound;
      } else {
        isStatic = false;
      }
    } else {
      isStatic = false;
    }
  }
  return { value: isStatic ? text : null, raw: word.raw, isStatic };
}

export function analyzeShellCommand(command: string, initialCwd: string): ShellAnalysis {
  const commands: AnalyzedCommand[] = [];
  const envAssignments: AnalyzedEnvAssignment[] = [];
  const writeTargets: AnalyzedWriteTarget[] = [];
  const pipesToInterpreter: PipeToInterpreter[] = [];
  const opaqueSegments: OpaqueSegment[] = [];

  function parseAndWalkScript(script: string, state: ShellState, rawContext: string): void {
    if (state.depth > MAX_SHELL_DEPTH) {
      opaqueSegments.push({
        raw: script.length > 0 ? script : rawContext,
        reason: `shell nesting depth exceeded limit (${MAX_SHELL_DEPTH})`,
      });
      return;
    }
    const parsed = parseShell(script);
    if (parsed.opaque) {
      opaqueSegments.push({
        raw: script,
        reason: parsed.parseError ?? "unrecognized shell syntax",
      });
    }
    walkCommandList(parsed.ast, state);
  }

  function resolveWord(word: ShellWord, state: ShellState): ResolvedArg {
    let text = "";
    let isStatic = true;

    for (const part of word.parts) {
      if (part.kind === "literal") {
        text += part.text;
      } else if (part.kind === "var") {
        const bound = state.vars.get(part.name);
        if (bound !== undefined && bound !== null) {
          text += bound;
        } else {
          isStatic = false;
        }
      } else if (part.kind === "cmdsub") {
        isStatic = false;
        const nested = cloneState(state);
        nested.depth = state.depth + 1;
        parseAndWalkScript(part.script, nested, part.raw);
      } else if (part.kind === "procsub") {
        isStatic = false;
        const nested = cloneState(state);
        nested.depth = state.depth + 1;
        parseAndWalkScript(part.script, nested, `${part.direction}(${part.script})`);
      } else {
        isStatic = false;
      }
    }

    return { value: isStatic ? text : null, raw: word.raw, isStatic };
  }

  function walkRedirects(
    redirects: readonly ShellRedirect[],
    state: ShellState,
    rawCommand: string,
  ): void {
    for (const redir of redirects) {
      const target = resolveWord(redir.target, state);
      if (isWriteRedirect(redir, target.value)) {
        writeTargets.push({
          kind: "redirect",
          target: target.isStatic ? target.value : null,
          raw: redir.target.raw,
          cwd: state.cwd,
          cwdUnknown: state.cwdUnknown,
          sourceCommand: rawCommand,
        });
      }
      // POSIX: unquoted here-doc bodies expand `$(...)` and backticks even for non-shell commands.
      if (
        (redir.op === "<<" || redir.op === "<<-") &&
        !redir.heredocQuoted &&
        redir.heredocBody &&
        redir.heredocBody.length > 0
      ) {
        for (const sub of scanEmbeddedCmdSubs(redir.heredocBody, false)) {
          const nested = cloneState(state);
          nested.depth = state.depth + 1;
          parseAndWalkScript(sub.script, nested, sub.raw);
        }
      }
    }
  }

  function walkCommandList(list: CommandListNode, state: ShellState): void {
    for (const andOr of list.items) {
      walkPipeline(andOr.first, state);
      for (const item of andOr.rest) {
        walkPipeline(item.pipeline, state);
      }
    }
  }

  function walkPipeline(pipeline: PipelineNode, state: ShellState): void {
    const cmds = pipeline.commands;
    for (let i = 0; i < cmds.length; i++) {
      const cmd = cmds[i];
      if (!cmd) continue;

      // Check `... | sh` / `... | bash` (Plan 2.1.2 row 21 & 2.1.6)
      if (i > 0 && cmd.type === "simple") {
        const previewArgs = cmd.words.map((w) => resolveWordStaticOnly(w, state));
        const unwrapped = unwrapCommand(previewArgs, state.cwd);
        if (unwrapped.cmdName !== null && SHELL_INTERPRETERS.has(unwrapped.cmdName)) {
          const prev = cmds[i - 1];
          const staticOutput =
            prev && prev.type === "simple" ? extractStaticEchoOrPrintf(prev, state) : null;
          if (staticOutput !== null) {
            const nested = cloneState(state);
            nested.depth = state.depth + 1;
            parseAndWalkScript(
              staticOutput,
              nested,
              `${prev?.type === "simple" ? prev.raw : ""} | ${cmd.raw}`,
            );
          } else {
            pipesToInterpreter.push({
              interpreter: unwrapped.cmdName,
              raw: `${prev && prev.type === "simple" ? prev.raw : "<pipeline>"} | ${cmd.raw}`,
            });
          }
        }
      }

      walkCommand(cmd, state);
    }
  }

  function analyzeResolvedInvocation(
    resolvedArgs: readonly ResolvedArg[],
    state: ShellState,
    prefixAssignments: readonly AnalyzedEnvAssignment[],
    redirects: readonly ShellRedirect[],
    rawCommand: string,
  ): void {
    if (resolvedArgs.length === 0) return;

    // Expand shell alias if the command name matches a previously defined alias
    const firstArg = resolvedArgs[0];
    if (firstArg?.isStatic && firstArg.value !== null && state.aliases.has(firstArg.value)) {
      const aliasBody = state.aliases.get(firstArg.value) ?? "";
      const restText = resolvedArgs
        .slice(1)
        .map((a) => a.raw)
        .join(" ");
      const expanded = restText ? `${aliasBody} ${restText}` : aliasBody;
      const nested = cloneState(state);
      nested.depth = state.depth + 1;
      // Remove this alias in nested scope to prevent self-recursive alias loops
      nested.aliases.delete(firstArg.value);
      parseAndWalkScript(expanded, nested, rawCommand);
      return;
    }

    const unwrapped = unwrapCommand(resolvedArgs, state.cwd);
    for (const a of unwrapped.extraAssignments) envAssignments.push(a);

    const effectiveCwd = unwrapped.cwdOverride ?? state.cwd;
    const effectiveCwdUnknown = state.cwdUnknown && !unwrapped.cwdOverride;

    for (const ns of unwrapped.nestedScripts) {
      if (ns.script !== null) {
        const nested = cloneState(state);
        nested.cwd = effectiveCwd;
        nested.cwdUnknown = effectiveCwdUnknown;
        nested.depth = state.depth + 1;
        parseAndWalkScript(ns.script, nested, rawCommand);
      } else {
        opaqueSegments.push({ raw: rawCommand, reason: "dynamic nested script in wrapper" });
      }
    }

    for (const extra of unwrapped.extraCommands) {
      analyzeResolvedInvocation(extra.args, state, [], [], extra.raw);
    }

    if (unwrapped.queryOnly) return;

    if (unwrapped.cmdName === null) {
      if (unwrapped.rawCmdName !== null) {
        opaqueSegments.push({
          raw: rawCommand,
          reason: `dynamic command name '${unwrapped.rawCmdName}'`,
        });
      }
      return;
    }

    const cmdName = unwrapped.cmdName;
    const cmdArgs = unwrapped.args;

    // Built-ins that update analysis state
    if (cmdName === "cd" || cmdName === "pushd") {
      const target = cmdArgs.find((a) => a.value !== "--" && a.value !== "-L" && a.value !== "-P");
      if (!target) {
        state.cwdUnknown = true;
      } else if (target.isStatic && target.value !== null && target.value !== "-") {
        if (!state.cwdUnknown || target.value.startsWith("/")) {
          state.cwd = joinPaths(state.cwd, target.value);
          state.cwdUnknown = false;
        }
      } else {
        state.cwdUnknown = true;
      }
      return;
    }

    if (cmdName === "set") {
      for (const a of cmdArgs) {
        if (a.value === "-a" || a.value === "-o") {
          if (a.value === "-a") state.exportAll = true;
        }
        if (a.value === "allexport") state.exportAll = true;
        if (a.value === "+a") state.exportAll = false;
      }
      return;
    }

    if (cmdName === "export" || cmdName === "declare" || cmdName === "typeset") {
      const isExportBuiltin =
        cmdName === "export" ||
        cmdArgs.some((a) => a.value !== null && /^-[a-zA-Z]*x/.test(a.value));
      for (const a of cmdArgs) {
        if (a.value?.startsWith("-")) continue;
        const text = a.value ?? a.raw;
        const eq = text.indexOf("=");
        if (eq > 0) {
          const name = text.slice(0, eq);
          const val = a.isStatic && a.value !== null ? a.value.slice(eq + 1) : null;
          state.vars.set(name, val);
          if (isExportBuiltin) {
            envAssignments.push({
              name,
              value: val,
              raw: a.raw,
              source: cmdName === "export" ? "export" : "declare",
            });
          }
        } else if (isExportBuiltin && /^[A-Za-z_][A-Za-z0-9_]*$/.test(text)) {
          envAssignments.push({
            name: text,
            value: state.vars.get(text) ?? null,
            raw: a.raw,
            source: cmdName === "export" ? "export" : "declare",
          });
        }
      }
      return;
    }

    if (cmdName === "alias") {
      for (const a of cmdArgs) {
        if (a.value?.startsWith("-")) continue;
        if (a.isStatic && a.value !== null) {
          const eq = a.value.indexOf("=");
          if (eq > 0) {
            const aliasName = a.value.slice(0, eq);
            const aliasVal = a.value.slice(eq + 1);
            state.aliases.set(aliasName, aliasVal);
            // Conservatively inspect the alias body right away (Plan 2.1.6)
            const nested = cloneState(state);
            nested.depth = state.depth + 1;
            parseAndWalkScript(aliasVal, nested, rawCommand);
          }
        } else {
          opaqueSegments.push({ raw: rawCommand, reason: "dynamic alias definition" });
        }
      }
      return;
    }

    // `eval` recursive unwrapping (Plan 2.1.6 & M2)
    if (cmdName === "eval") {
      const allStatic = cmdArgs.every((a) => a.isStatic && a.value !== null);
      if (allStatic && cmdArgs.length > 0) {
        const joined = cmdArgs.map((a) => a.value ?? "").join(" ");
        const nested = cloneState(state);
        nested.cwd = effectiveCwd;
        nested.cwdUnknown = effectiveCwdUnknown;
        nested.depth = state.depth + 1;
        parseAndWalkScript(joined, nested, rawCommand);
      } else if (cmdArgs.length > 0) {
        opaqueSegments.push({ raw: rawCommand, reason: "dynamic eval argument" });
        // Also analyze the static-token projection so unset variables between static tokens
        // (e.g. `eval "git" $UNSET_VAR "push" origin main`) still hit structured deny rules.
        const staticTokens = cmdArgs
          .filter((a) => a.isStatic && a.value !== null && a.value.length > 0)
          .map((a) => a.value ?? "");
        if (staticTokens.length > 0) {
          const nested = cloneState(state);
          nested.cwd = effectiveCwd;
          nested.cwdUnknown = effectiveCwdUnknown;
          nested.depth = state.depth + 1;
          parseAndWalkScript(staticTokens.join(" "), nested, rawCommand);
        }
      }
      return;
    }

    // Shell `-c` and here-doc / here-string fed to shell (Plan 2.1.6)
    if (SHELL_INTERPRETERS.has(cmdName)) {
      const cScript = extractShellCScript(cmdName, cmdArgs);
      if (cScript.found) {
        if (cScript.script !== null) {
          const nested = cloneState(state);
          nested.cwd = effectiveCwd;
          nested.cwdUnknown = effectiveCwdUnknown;
          nested.depth = state.depth + 1;
          parseAndWalkScript(cScript.script, nested, rawCommand);
        } else {
          opaqueSegments.push({ raw: rawCommand, reason: `dynamic ${cmdName} -c script` });
        }
        return;
      }

      // Check here-doc or here-string fed to shell (`bash <<EOF ... EOF`, `bash <<< "..."`)
      let fedScript = false;
      for (const r of redirects) {
        if (r.op === "<<" || r.op === "<<-") {
          fedScript = true;
          if (r.heredocBody !== undefined) {
            const nested = cloneState(state);
            nested.cwd = effectiveCwd;
            nested.cwdUnknown = effectiveCwdUnknown;
            nested.depth = state.depth + 1;
            parseAndWalkScript(r.heredocBody, nested, rawCommand);
          }
        } else if (r.op === "<<<") {
          fedScript = true;
          const resolved = resolveWord(r.target, state);
          if (resolved.isStatic && resolved.value !== null) {
            const nested = cloneState(state);
            nested.cwd = effectiveCwd;
            nested.cwdUnknown = effectiveCwdUnknown;
            nested.depth = state.depth + 1;
            parseAndWalkScript(resolved.value, nested, rawCommand);
          } else {
            opaqueSegments.push({
              raw: rawCommand,
              reason: `dynamic here-string fed to ${cmdName}`,
            });
          }
        }
      }
      if (fedScript) return;
    }

    // PowerShell / cmd invocation: mark opaque so keyword & PowerShell fallback checks run (Plan 2.4.5)
    const lowerCmd = cmdName.toLowerCase();
    if (lowerCmd === "powershell" || lowerCmd === "pwsh" || lowerCmd === "cmd") {
      opaqueSegments.push({ raw: rawCommand, reason: `non-POSIX shell invocation '${cmdName}'` });
    }

    // Collect command-level write targets & inline code payloads
    const cmdWrites = extractCommandWriteTargets(
      cmdName,
      cmdArgs,
      effectiveCwd,
      effectiveCwdUnknown,
      rawCommand,
    );
    for (const wt of cmdWrites) writeTargets.push(wt);

    commands.push({
      name: cmdName,
      rawName: unwrapped.rawCmdName ?? cmdName,
      args: cmdArgs,
      rawCommand,
      cwd: effectiveCwd,
      cwdUnknown: effectiveCwdUnknown,
      assignments: [...prefixAssignments, ...unwrapped.extraAssignments],
      wrappers: unwrapped.wrappers,
    });
  }

  function walkSimpleCommand(node: SimpleCommandNode, state: ShellState): void {
    const prefixAssignments: AnalyzedEnvAssignment[] = [];
    const isStandaloneAssign = node.words.length === 0;

    for (const assign of node.assignments) {
      const resolved = resolveWord(assign.value, state);
      const entry: AnalyzedEnvAssignment = {
        name: assign.name,
        value: resolved.isStatic ? resolved.value : null,
        raw: assign.raw,
        source: isStandaloneAssign ? (state.exportAll ? "set-a" : "standalone") : "prefix",
      };
      if (isStandaloneAssign) {
        state.vars.set(assign.name, entry.value);
        envAssignments.push(entry);
      } else {
        prefixAssignments.push(entry);
        envAssignments.push(entry);
      }
    }

    walkRedirects(node.redirects, state, node.raw);

    if (node.words.length === 0) return;
    const resolvedArgs = node.words.map((w) => resolveWord(w, state));
    analyzeResolvedInvocation(resolvedArgs, state, prefixAssignments, node.redirects, node.raw);
  }

  function walkCommand(node: CommandNode, state: ShellState): void {
    switch (node.type) {
      case "simple":
        walkSimpleCommand(node, state);
        return;

      case "subshell": {
        // Subshell has isolated cwd and variable scope (Plan 2.1.6)
        const sub = cloneState(state);
        sub.depth = state.depth + 1;
        if (sub.depth > MAX_SHELL_DEPTH) {
          opaqueSegments.push({
            raw: "(...)",
            reason: `shell nesting depth exceeded limit (${MAX_SHELL_DEPTH})`,
          });
        } else {
          walkCommandList(node.body, sub);
        }
        walkRedirects(node.redirects, state, "(...)");
        return;
      }

      case "group":
        walkCommandList(node.body, state);
        walkRedirects(node.redirects, state, "{ ... }");
        return;

      case "if":
        for (const br of node.branches) {
          walkCommandList(br.condition, state);
          walkCommandList(br.body, cloneState(state));
        }
        if (node.elseBody) walkCommandList(node.elseBody, cloneState(state));
        walkRedirects(node.redirects, state, "if ... fi");
        return;

      case "loop":
        walkCommandList(node.condition, state);
        walkCommandList(node.body, cloneState(state));
        walkRedirects(node.redirects, state, `${node.kind} ... done`);
        return;

      case "for":
        for (const item of node.items) resolveWord(item, state);
        walkCommandList(node.body, cloneState(state));
        walkRedirects(node.redirects, state, `for ${node.variable} ... done`);
        return;

      case "case":
        resolveWord(node.subject, state);
        for (const cl of node.clauses) {
          for (const pat of cl.patterns) resolveWord(pat, state);
          walkCommandList(cl.body, cloneState(state));
        }
        walkRedirects(node.redirects, state, "case ... esac");
        return;

      case "function":
        // Always inspect function body conservatively (Plan 2.1.6)
        walkCommand(node.body, cloneState(state));
        return;
    }
  }

  const rootState: ShellState = {
    cwd: initialCwd,
    cwdUnknown: false,
    vars: new Map(),
    aliases: new Map(),
    exportAll: false,
    depth: 0,
  };

  parseAndWalkScript(command, rootState, command);

  return {
    commands,
    envAssignments,
    writeTargets,
    pipesToInterpreter,
    opaqueSegments,
  };
}
