// AST walker: constant propagation, `cd` tracking, recursive unwrapping, and analysis (Plan 2.1.6).
import { joinPaths } from "../paths.ts";
import {
  bindPositional,
  cloneState,
  createRootState,
  extractStaticEchoOrPrintf,
  firstStdinShell,
  isStdinPath,
  isWriteRedirect,
  parseParamDefault,
  procsubScriptOf,
  resolveWordStaticOnly,
  staticOutputOfScript,
  type ShellState,
} from "./expand-helpers.ts";
import {
  extractInlineCommandStrings,
  inlineCodeExecs,
  interpreterReadsProgramFromStdin,
} from "./inline-code.ts";
import { scanEmbeddedCmdSubs } from "./lex-helpers.ts";
import { readPackageScriptBodies } from "./package-scripts.ts";
import { parseShell } from "./parser.ts";
import { SHELL_INTERPRETERS, extractShellCScript } from "./shell-c.ts";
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
import { MAX_WRAPPER_LAYERS, unwrapCommand } from "./wrappers.ts";
import { extractCommandWriteTargets } from "./writes.ts";

/** Name of the shell reading this pipeline stage's stdin as its program, if any (row 21). */
function stdinShellOf(cmd: CommandNode, state: ShellState): string | null {
  if (cmd.type === "subshell" || cmd.type === "group") return firstStdinShell(cmd.body, state);
  if (cmd.type !== "simple") return null;
  const unwrapped = unwrapCommand(
    cmd.words.map((w) => resolveWordStaticOnly(w, state)),
    state.cwd,
  );
  const name = unwrapped.cmdName;
  if (name !== null && SHELL_INTERPRETERS.has(name)) return name;
  if ((name === "source" || name === ".") && isStdinPath(unwrapped.args[0]?.value)) return name;
  return null;
}

export function analyzeShellCommand(
  command: string,
  initialCwd: string,
  repoRoot?: string,
): ShellAnalysis {
  const commands: AnalyzedCommand[] = [];
  const envAssignments: AnalyzedEnvAssignment[] = [];
  const writeTargets: AnalyzedWriteTarget[] = [];
  const pipesToInterpreter: PipeToInterpreter[] = [];
  const opaqueSegments: OpaqueSegment[] = [];
  const activePackageScripts = new Set<string>();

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

  /** Walk `script` one level deeper, in `state`'s scope or at `cwd` when given. */
  function walkNested(
    script: string,
    state: ShellState,
    rawContext: string,
    cwd?: { readonly cwd: string; readonly unknown: boolean },
  ): ShellState {
    const nested = cloneState(state);
    if (cwd) {
      nested.cwd = cwd.cwd;
      nested.cwdUnknown = cwd.unknown;
    }
    nested.depth = state.depth + 1;
    parseAndWalkScript(script, nested, rawContext);
    return nested;
  }

  function walkPackageScripts(
    manager: string,
    args: readonly ResolvedArg[],
    state: ShellState,
    cwd: { readonly cwd: string; readonly unknown: boolean },
    raw: string,
  ): void {
    if (!repoRoot) return;
    const scripts = readPackageScriptBodies(manager, args, cwd, repoRoot);
    if (!scripts) return;
    if (scripts.opaque) opaqueSegments.push({ raw, reason: "unresolved package script" });
    for (const script of scripts.bodies) {
      const key = JSON.stringify([script.cwd, script.name]);
      if (activePackageScripts.has(key)) {
        opaqueSegments.push({ raw, reason: "recursive package script" });
        continue;
      }
      activePackageScripts.add(key);
      const nested = createRootState(script.cwd);
      nested.depth = state.depth + 1;
      parseAndWalkScript(script.body, nested, raw);
      activePackageScripts.delete(key);
    }
  }

  function resolveWord(word: ShellWord, state: ShellState): ResolvedArg {
    let text = "";
    let isStatic = true;
    const segments: (string | null)[] = [];
    let defaultText: string | null = "";
    const sources: string[] = [];
    const pushText = (t: string): void => {
      text += t;
      const last = segments.length - 1;
      if (last >= 0 && segments[last] !== null) segments[last] = `${segments[last] ?? ""}${t}`;
      else segments.push(t);
      if (defaultText !== null) defaultText += t;
    };
    const pushDynamic = (fallback: string | null): void => {
      isStatic = false;
      segments.push(null);
      defaultText = defaultText === null || fallback === null ? null : defaultText + fallback;
    };

    for (const part of word.parts) {
      if (part.kind === "literal") {
        pushText(part.text);
      } else if (part.kind === "var") {
        const bound = state.vars.get(part.name);
        if (bound !== undefined && bound !== null) {
          pushText(bound);
        } else {
          pushDynamic(null);
          const source = state.varSources.get(part.name);
          if (source) sources.push(source);
        }
      } else if (part.kind === "cmdsub") {
        pushDynamic(null);
        walkNested(part.script, state, part.raw);
      } else if (part.kind === "procsub") {
        pushDynamic(null);
        walkNested(part.script, state, `${part.direction}(${part.script})`);
      } else {
        const param = parseParamDefault(part.raw);
        const bound = param ? state.vars.get(param.name) : undefined;
        if (param && bound !== undefined && bound !== null) {
          pushText(param.colon && bound === "" ? param.word : bound);
        } else {
          pushDynamic(param ? param.word : null);
          const source = param ? state.varSources.get(param.name) : undefined;
          if (source) sources.push(source);
        }
      }
    }

    const only = word.parts.length === 1 ? word.parts[0] : undefined;
    return {
      value: isStatic ? text : null,
      raw: word.raw,
      isStatic,
      ...(isStatic ? {} : { segments }),
      ...(!isStatic && defaultText !== null ? { defaultValue: defaultText } : {}),
      ...(only?.kind === "procsub"
        ? { procsub: { direction: only.direction, script: only.script } }
        : {}),
      ...(sources.length > 0 ? { provenance: sources.join("\n") } : {}),
    };
  }

  /** Resolve command words, splitting unquoted static expansions and `$@` the way the shell does. */
  function resolveWords(words: readonly ShellWord[], state: ShellState): ResolvedArg[] {
    const out: ResolvedArg[] = [];
    for (const w of words) {
      const only = w.parts.length === 1 ? w.parts[0] : undefined;
      if (only?.kind === "var" && (only.name === "@" || only.name === "*") && state.positional) {
        for (const p of state.positional) {
          out.push(
            p === null
              ? { value: null, raw: w.raw, isStatic: false, segments: [null] }
              : {
                  value: p,
                  raw: p,
                  isStatic: true,
                },
          );
        }
        continue;
      }
      const r = resolveWord(w, state);
      const splits =
        !w.quoted &&
        r.value !== null &&
        w.parts.some((p) => p.kind === "var") &&
        /\s/.test(r.value);
      if (!splits || r.value === null) {
        out.push(r);
        continue;
      }
      for (const piece of r.value.split(/\s+/)) {
        if (piece !== "") out.push({ value: piece, raw: piece, isStatic: true });
      }
    }
    return out;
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
          ...(target.provenance ? { provenance: target.provenance } : {}),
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
          walkNested(sub.script, state, sub.raw);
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

      // `... | sh`, `... | (bash)`, `... | source /dev/stdin` (Plan 2.1.2 row 21 & 2.1.6)
      const shell = i > 0 ? stdinShellOf(cmd, state) : null;
      if (shell !== null) {
        const prev = cmds[i - 1];
        const prevRaw = prev?.type === "simple" ? prev.raw : "<pipeline>";
        const staticOutput =
          prev?.type === "simple" ? extractStaticEchoOrPrintf(prev, state) : null;
        if (staticOutput !== null) {
          walkNested(staticOutput, state, `${prevRaw} | ${shell}`);
        } else {
          pipesToInterpreter.push({ interpreter: shell, raw: `${prevRaw} | ${shell}` });
        }
      }

      walkCommand(cmd, state);
    }
  }

  /** Program text fed to a shell through `<(...)`: parse static `echo`/`printf` output, else row 21. */
  function feedProcsub(script: string, shell: string, state: ShellState, raw: string): void {
    const output = staticOutputOfScript(script, state);
    if (output !== null) walkNested(output, state, raw);
    else pipesToInterpreter.push({ interpreter: shell, raw });
  }

  /**
   * A shell or `source`/`.` that reads its program from a here-doc, here-string or process
   * substitution. Returns true when the program was found and analyzed.
   */
  function feedShellProgram(
    shell: string,
    operand: ResolvedArg | undefined,
    stdinIsProgram: boolean,
    redirects: readonly ShellRedirect[],
    state: ShellState,
    cwd: { readonly cwd: string; readonly unknown: boolean },
    rawCommand: string,
  ): boolean {
    if (operand?.procsub?.direction === "<") {
      feedProcsub(operand.procsub.script, shell, state, rawCommand);
      return true;
    }
    if (!stdinIsProgram) return false;
    let fed = false;
    for (const r of redirects) {
      if (r.op === "<<" || r.op === "<<-") {
        fed = true;
        if (r.heredocBody !== undefined) walkNested(r.heredocBody, state, rawCommand, cwd);
      } else if (r.op === "<<<") {
        fed = true;
        const resolved = resolveWord(r.target, state);
        if (resolved.isStatic && resolved.value !== null) {
          walkNested(resolved.value, state, rawCommand, cwd);
        } else {
          opaqueSegments.push({ raw: rawCommand, reason: `dynamic here-string fed to ${shell}` });
        }
      } else if (r.op === "<") {
        const script = procsubScriptOf(r.target);
        if (script !== null) {
          fed = true;
          feedProcsub(script, shell, state, rawCommand);
        }
      }
    }
    return fed;
  }

  /** Inline code that starts processes: keyword fallback on the code and its command strings parsed. */
  function walkInlineExecCode(code: string, cmdName: string, state: ShellState): void {
    if (!inlineCodeExecs(code)) return;
    opaqueSegments.push({ raw: code, reason: `inline ${cmdName} code starts a process` });
    for (const s of extractInlineCommandStrings(code)) walkNested(s, state, code);
  }

  function updateStateForBuiltin(
    cmdName: string,
    cmdArgs: readonly ResolvedArg[],
    state: ShellState,
    rawCommand: string,
  ): boolean {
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
      return true;
    }

    if (cmdName === "set") {
      for (const a of cmdArgs) {
        if (a.value === "-a" || a.value === "allexport") state.exportAll = true;
        if (a.value === "+a") state.exportAll = false;
      }
      // `set -- a b c` (or `set a b c`) replaces the positional parameters `"$@"`.
      const dashDash = cmdArgs.findIndex((a) => a.value === "--");
      const first = cmdArgs[0]?.value;
      const params =
        dashDash !== -1
          ? cmdArgs.slice(dashDash + 1)
          : first !== undefined && first !== null && !/^[-+]/.test(first)
            ? cmdArgs
            : null;
      if (params !== null) {
        const zero = state.vars.get("0");
        bindPositional(state, [
          { value: zero ?? null, raw: "$0", isStatic: zero != null },
          ...params,
        ]);
        if (zero === undefined) state.vars.delete("0");
      }
      return true;
    }

    if (cmdName === "read") {
      for (const a of cmdArgs) {
        if (a.value === null || a.value.startsWith("-")) continue;
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(a.value)) continue;
        state.vars.set(a.value, null);
        state.varSources.set(a.value, rawCommand);
      }
      return false;
    }

    if (cmdName === "export" || cmdName === "declare" || cmdName === "typeset") {
      const isExportBuiltin =
        cmdName === "export" ||
        cmdArgs.some((a) => a.value !== null && /^-[a-zA-Z]*x/.test(a.value));
      const source = cmdName === "export" ? "export" : "declare";
      for (const a of cmdArgs) {
        if (a.value?.startsWith("-")) continue;
        const text = a.value ?? a.raw;
        const eq = text.indexOf("=");
        if (eq > 0) {
          const name = text.slice(0, eq);
          const val = a.isStatic && a.value !== null ? a.value.slice(eq + 1) : null;
          state.vars.set(name, val);
          if (val === null) state.varSources.set(name, a.raw);
          else state.varSources.delete(name);
          if (isExportBuiltin) envAssignments.push({ name, value: val, raw: a.raw, source });
        } else if (isExportBuiltin && /^[A-Za-z_][A-Za-z0-9_]*$/.test(text)) {
          envAssignments.push({
            name: text,
            value: state.vars.get(text) ?? null,
            raw: a.raw,
            source,
          });
        }
      }
      return true;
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
            walkNested(aliasVal, state, rawCommand);
          }
        } else {
          opaqueSegments.push({ raw: rawCommand, reason: "dynamic alias definition" });
        }
      }
      return true;
    }
    return false;
  }

  function analyzeResolvedInvocation(
    resolvedArgs: readonly ResolvedArg[],
    state: ShellState,
    prefixAssignments: readonly AnalyzedEnvAssignment[],
    redirects: readonly ShellRedirect[],
    rawCommand: string,
  ): void {
    if (resolvedArgs.length === 0) return;

    // `${VAR:-word}` with VAR unset: also analyze the command as if every default applied.
    if (resolvedArgs.some((a) => !a.isStatic && a.defaultValue !== undefined)) {
      const withDefaults = resolvedArgs.map((a) =>
        !a.isStatic && a.defaultValue !== undefined
          ? { value: a.defaultValue, raw: a.raw, isStatic: true }
          : a,
      );
      analyzeResolvedInvocation(
        withDefaults,
        cloneState(state),
        prefixAssignments,
        redirects,
        rawCommand,
      );
    }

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
    if (unwrapped.overflow) {
      opaqueSegments.push({
        raw: rawCommand,
        reason: `more than ${MAX_WRAPPER_LAYERS} wrapper layers`,
        deny: true,
      });
      return;
    }
    for (const reason of unwrapped.opaqueReasons) opaqueSegments.push({ raw: rawCommand, reason });
    for (const a of unwrapped.extraAssignments) envAssignments.push(a);

    const cwd = {
      cwd: unwrapped.cwdOverride ?? state.cwd,
      unknown: state.cwdUnknown && !unwrapped.cwdOverride,
    };

    for (const ns of unwrapped.nestedScripts) {
      if (ns.script !== null) {
        walkNested(ns.script, state, rawCommand, cwd);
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

    if (updateStateForBuiltin(cmdName, cmdArgs, state, rawCommand)) return;

    walkPackageScripts(cmdName, cmdArgs, state, cwd, rawCommand);

    // `eval` recursive unwrapping (Plan 2.1.6 & M2)
    if (cmdName === "eval") {
      const allStatic = cmdArgs.every((a) => a.isStatic && a.value !== null);
      if (allStatic && cmdArgs.length > 0) {
        walkNested(cmdArgs.map((a) => a.value ?? "").join(" "), state, rawCommand, cwd);
      } else if (cmdArgs.length > 0) {
        opaqueSegments.push({ raw: rawCommand, reason: "dynamic eval argument" });
        // Also analyze the static-token projection so unset variables between static tokens
        // (e.g. `eval "git" $UNSET_VAR "push" origin main`) still hit structured deny rules.
        const staticTokens = cmdArgs
          .filter((a) => a.isStatic && a.value !== null && a.value.length > 0)
          .map((a) => a.value ?? "");
        if (staticTokens.length > 0) walkNested(staticTokens.join(" "), state, rawCommand, cwd);
      }
      return;
    }

    // Shell `-c`, and programs fed to a shell or `source` (Plan 2.1.6)
    if (SHELL_INTERPRETERS.has(cmdName)) {
      const inv = extractShellCScript(cmdName, cmdArgs);
      if (inv.found) {
        if (inv.script !== null) {
          const nested = cloneState(state);
          nested.cwd = cwd.cwd;
          nested.cwdUnknown = cwd.unknown;
          nested.depth = state.depth + 1;
          bindPositional(nested, cmdArgs.slice(inv.operandIndex + 1));
          parseAndWalkScript(inv.script, nested, rawCommand);
        } else {
          opaqueSegments.push({ raw: rawCommand, reason: `dynamic ${cmdName} -c script` });
        }
        return;
      }
      const operand = inv.operandIndex >= 0 ? cmdArgs[inv.operandIndex] : undefined;
      // Existing behavior: a here-doc or here-string on a shell is read as its program.
      if (feedShellProgram(cmdName, operand, true, redirects, state, cwd, rawCommand)) return;
    }
    if (cmdName === "source" || cmdName === ".") {
      const operand = cmdArgs.find((a) => a.value !== "--");
      const fromStdin = isStdinPath(operand?.value);
      if (feedShellProgram(cmdName, operand, fromStdin, redirects, state, cwd, rawCommand)) return;
    }

    // PowerShell / cmd invocation: mark opaque so keyword & PowerShell fallback checks run (Plan 2.4.5)
    if (cmdName === "powershell" || cmdName === "pwsh" || cmdName === "cmd") {
      opaqueSegments.push({ raw: rawCommand, reason: `non-POSIX shell invocation '${cmdName}'` });
    }

    // Collect command-level write targets & inline code payloads
    const cmdWrites = extractCommandWriteTargets(
      cmdName,
      cmdArgs,
      cwd.cwd,
      cwd.unknown,
      rawCommand,
    );
    if (
      interpreterReadsProgramFromStdin(
        cmdName,
        cmdArgs.map((a) => (a.isStatic ? a.value : null)),
      )
    ) {
      for (const r of redirects) {
        const code =
          r.op === "<<" || r.op === "<<-"
            ? (r.heredocBody ?? null)
            : r.op === "<<<"
              ? (resolveWord(r.target, state).value ?? r.target.raw)
              : null;
        if (code === null) continue;
        cmdWrites.push({
          kind: "inline-code",
          target: code,
          raw: code,
          cwd: cwd.cwd,
          cwdUnknown: cwd.unknown,
          sourceCommand: rawCommand,
        });
      }
    }
    for (const wt of cmdWrites) {
      writeTargets.push(wt);
      if (wt.kind === "inline-code") walkInlineExecCode(wt.target ?? wt.raw, cmdName, state);
    }

    commands.push({
      name: cmdName,
      rawName: unwrapped.rawCmdName ?? cmdName,
      args: cmdArgs,
      rawCommand,
      cwd: cwd.cwd,
      cwdUnknown: cwd.unknown,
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
        if (entry.value === null) state.varSources.set(assign.name, assign.raw);
        else state.varSources.delete(assign.name);
        envAssignments.push(entry);
      } else {
        prefixAssignments.push(entry);
        envAssignments.push(entry);
      }
    }

    walkRedirects(node.redirects, state, node.raw);

    if (node.words.length === 0) return;
    const resolvedArgs = resolveWords(node.words, state);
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

      case "for": {
        const items = resolveWords(node.items, state);
        const body = cloneState(state);
        const single = items.length === 1 ? items[0] : undefined;
        if (single?.isStatic && single.value !== null) {
          body.vars.set(node.variable, single.value);
          body.varSources.delete(node.variable);
        } else {
          body.vars.set(node.variable, null);
          body.varSources.set(node.variable, node.items.map((w) => w.raw).join(" "));
        }
        walkCommandList(node.body, body);
        walkRedirects(node.redirects, state, `for ${node.variable} ... done`);
        return;
      }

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

  parseAndWalkScript(command, createRootState(initialCwd), command);

  return {
    commands,
    envAssignments,
    writeTargets,
    pipesToInterpreter,
    opaqueSegments,
  };
}
