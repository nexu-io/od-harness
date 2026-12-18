// AST walker: constant propagation, `cd` tracking, recursive unwrapping, and analysis (Plan 2.1.6).
import {
  bindPositional,
  cloneState,
  createRootState,
  depthOverflow,
  extractStaticEchoOrPrintf,
  firstStdinShell,
  isStdinPath,
  isWriteRedirect,
  parseParamDefault,
  procsubScriptOf,
  resolveWordStaticOnly,
  staticOutputOfScript,
  unquotedFlag,
  type ShellState,
} from "./expand-helpers.ts";
import { interpreterReadsProgramFromStdin } from "./inline-code.ts";
import { extractInlineCommands } from "./inline-exec.ts";
import { MAX_BRACE_WORDS, braceExpandWord } from "./braces.ts";
import { type BuiltinContext, updateStateForBuiltin } from "./builtins.ts";
import { createGlobCollector, hasGlobSyntax } from "./globs.ts";
import { scanEmbeddedCmdSubs } from "./lex-helpers.ts";
import { ManifestReadError } from "./package-workspace.ts";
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

/** Text a simple command writes: its `echo`/`printf` output, here-docs, here-strings, piped echo. */
function writtenContent(
  node: SimpleCommandNode,
  state: ShellState,
  piped: string | null,
): string | null {
  const parts = [extractStaticEchoOrPrintf(node, state), piped];
  for (const r of node.redirects) {
    if (r.op === "<<" || r.op === "<<-") parts.push(r.heredocBody ?? null);
    else if (r.op === "<<<") parts.push(resolveWordStaticOnly(r.target, state).value);
  }
  const known = parts.filter((p): p is string => p !== null);
  return known.length > 0 ? known.join("\n") : null;
}

export function analyzeShellCommand(
  command: string,
  initialCwd: string,
  repoRoot?: string,
  denyDeepPackageScripts = true,
): ShellAnalysis {
  const commands: AnalyzedCommand[] = [];
  const envAssignments: AnalyzedEnvAssignment[] = [];
  const writeTargets: AnalyzedWriteTarget[] = [];
  const pipesToInterpreter: PipeToInterpreter[] = [];
  const opaqueSegments: OpaqueSegment[] = [];
  const activePackageScripts = new Set<string>();

  function recordDepthOverflow(raw: string): void {
    const deny = denyDeepPackageScripts && activePackageScripts.size > 0;
    opaqueSegments.push(depthOverflow(raw, deny));
  }

  function parseAndWalkScript(script: string, state: ShellState, rawContext: string): void {
    if (state.depth > MAX_SHELL_DEPTH) {
      recordDepthOverflow(script || rawContext);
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
  ): boolean {
    if (!repoRoot) return false;
    let scripts;
    try {
      scripts = readPackageScriptBodies(manager, args, cwd, repoRoot);
    } catch (error) {
      if (!(error instanceof ManifestReadError)) throw error;
      opaqueSegments.push({ raw, reason: "could not read package manifest", deny: true });
      return false;
    }
    if (!scripts) return false;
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
    return scripts.allScriptsFound === true;
  }

  const builtins: BuiltinContext = {
    envAssignments,
    opaqueSegments,
    walkAlias: (body, state, raw) => walkNested(body, state, raw),
  };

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

    const glob = word.quoting ? createGlobCollector() : null;
    word.parts.forEach((part, k) => {
      const quoting = word.quoting?.[k] ?? "q";
      if (part.kind === "literal") {
        pushText(part.text);
        glob?.add(part.text, quoting);
      } else if (part.kind === "var") {
        const bound =
          part.name === "PWD" && !state.vars.has("PWD") && !state.cwdUnknown
            ? state.cwd
            : state.vars.get(part.name);
        if (bound !== undefined && bound !== null) {
          pushText(bound);
          glob?.add(bound, quoting);
        } else {
          pushDynamic(null);
          glob?.dynamic();
          const source = state.varSources.get(part.name);
          if (source) sources.push(source);
        }
      } else if (part.kind === "cmdsub") {
        pushDynamic(null);
        glob?.dynamic();
        walkNested(part.script, state, part.raw);
      } else if (part.kind === "procsub") {
        pushDynamic(null);
        glob?.dynamic();
        walkNested(part.script, state, `${part.direction}(${part.script})`);
      } else {
        const param = parseParamDefault(part.raw);
        const bound = param ? state.vars.get(param.name) : undefined;
        if (param && bound !== undefined && bound !== null) {
          const value = param.colon && bound === "" ? param.word : bound;
          pushText(value);
          glob?.add(value, quoting);
        } else {
          pushDynamic(param ? param.word : null);
          glob?.dynamic();
          const source = param ? state.varSources.get(param.name) : undefined;
          if (source) sources.push(source);
        }
      }
    });
    // An unquoted glob makes the word non-static; its literal text is the no-match fallback.
    const globbed = glob?.finish() ?? null;
    const literal = isStatic && globbed !== null ? text : defaultText;
    isStatic = isStatic && globbed === null;

    const only = word.parts.length === 1 ? word.parts[0] : undefined;
    return {
      value: isStatic ? text : null,
      raw: word.raw,
      isStatic,
      ...(isStatic
        ? {}
        : { segments: globbed !== null && literal === text ? globbed.segments : segments }),
      ...(!isStatic && literal !== null ? { defaultValue: literal } : {}),
      ...(only?.kind === "procsub"
        ? { procsub: { direction: only.direction, script: only.script } }
        : {}),
      ...(sources.length > 0 ? { provenance: sources.join("\n") } : {}),
      ...(globbed !== null ? { glob: { pattern: globbed.pattern } } : {}),
      ...unquotedFlag(word),
    };
  }

  /**
   * Brace-expand a word. Past the limit it stays one word with `*` for each brace expression, and
   * the command also goes through the keyword fallback.
   */
  function braceWords(word: ShellWord, rawContext: string): readonly ShellWord[] {
    const braced = braceExpandWord(word);
    if (braced.overflow) {
      for (const w of braced.words) overflowWords.add(w);
      opaqueSegments.push({
        raw: rawContext,
        reason: `brace expansion beyond ${MAX_BRACE_WORDS} words`,
      });
    }
    return braced.words;
  }
  /** Words standing for a brace expansion past the limit: their `*` is not literal text. */
  const overflowWords = new WeakSet<ShellWord>();
  function withoutOverflowLiteral(word: ShellWord, r: ResolvedArg): ResolvedArg {
    if (!overflowWords.has(word) || r.defaultValue === undefined) return r;
    const { defaultValue: _literal, ...rest } = r;
    return rest;
  }

  /**
   * Resolve command words: brace expansion, then splitting unquoted static expansions and `$@` the
   * way the shell does.
   */
  function resolveWords(
    words: readonly ShellWord[],
    state: ShellState,
    rawContext: string,
  ): ResolvedArg[] {
    const out: ResolvedArg[] = [];
    for (const w of words.flatMap((word) => braceWords(word, rawContext))) {
      const only = w.parts.length === 1 ? w.parts[0] : undefined;
      if (only?.kind === "var" && (only.name === "@" || only.name === "*") && state.positional) {
        for (const p of state.positional) {
          out.push(
            p === null
              ? { value: null, raw: w.raw, isStatic: false, segments: [null], ...unquotedFlag(w) }
              : { value: p, raw: p, isStatic: true, ...unquotedFlag(w) },
          );
        }
        continue;
      }
      const r = withoutOverflowLiteral(w, resolveWord(w, state));
      const text = r.value ?? (r.glob?.pattern != null ? (r.defaultValue ?? null) : null);
      const splits =
        !w.quoted && text !== null && w.parts.some((p) => p.kind === "var") && /\s/.test(text);
      if (!splits || text === null) {
        out.push(r);
        continue;
      }
      for (const piece of text.split(/\s+/)) {
        if (piece === "") continue;
        out.push(
          hasGlobSyntax(piece)
            ? {
                value: null,
                raw: piece,
                isStatic: false,
                segments: [null],
                defaultValue: piece,
                glob: { pattern: piece },
                unquotedExpansion: true,
              }
            : { value: piece, raw: piece, isStatic: true, unquotedExpansion: true },
        );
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
        // bash and zsh brace-expand and glob a redirect target (zsh writes to every word).
        const words = braceWords(redir.target, rawCommand);
        for (const t of words[0] === redir.target
          ? [target]
          : words.map((w) => resolveWord(w, state))) {
          writeTargets.push({
            kind: "redirect",
            target: t.isStatic ? t.value : null,
            raw: t.raw,
            cwd: state.cwd,
            cwdUnknown: state.cwdUnknown,
            sourceCommand: rawCommand,
            ...(t.provenance ? { provenance: t.provenance } : {}),
            ...(t.glob?.pattern != null ? { pattern: t.glob.pattern } : {}),
          });
        }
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

  /** Static output of the previous pipeline stage, read by the next simple command (review I5). */
  let pipedInput: string | null = null;

  function walkPipeline(pipeline: PipelineNode, state: ShellState): void {
    const cmds = pipeline.commands;
    for (let i = 0; i < cmds.length; i++) {
      const cmd = cmds[i];
      if (!cmd) continue;
      const prev = i > 0 ? cmds[i - 1] : undefined;
      const staticOutput = prev?.type === "simple" ? extractStaticEchoOrPrintf(prev, state) : null;

      // `... | sh`, `... | (bash)`, `... | source /dev/stdin` (Plan 2.1.2 row 21 & 2.1.6)
      const shell = i > 0 ? stdinShellOf(cmd, state) : null;
      if (shell !== null) {
        const prevRaw = prev?.type === "simple" ? prev.raw : "<pipeline>";
        if (staticOutput !== null) {
          walkNested(staticOutput, state, `${prevRaw} | ${shell}`);
        } else {
          pipesToInterpreter.push({ interpreter: shell, raw: `${prevRaw} | ${shell}` });
        }
      }

      pipedInput = staticOutput;
      walkCommand(cmd, state);
      pipedInput = null;
    }
  }

  /** Attach `content` to the file writes `node` added from index `first` on. */
  function attachWrittenContent(
    node: SimpleCommandNode,
    state: ShellState,
    piped: string | null,
    first: number,
  ): void {
    let content: string | null | undefined;
    for (let k = first; k < writeTargets.length; k++) {
      const wt = writeTargets[k];
      if (wt === undefined || wt.kind === "inline-code" || wt.sourceCommand !== node.raw) continue;
      if (wt.content !== undefined) continue;
      if (content === undefined) content = writtenContent(node, state, piped);
      if (content !== null) writeTargets[k] = { ...wt, content };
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

  function walkInlineExecCode(code: string, cmdName: string, state: ShellState): void {
    for (const { script, hint } of extractInlineCommands(code, cmdName)) {
      opaqueSegments.push({ raw: hint, reason: `inline ${cmdName} code starts a process` });
      if (script) walkNested(script, state, hint);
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

    const unwrapped = unwrapCommand(resolvedArgs, state.cwd, state.cwdUnknown);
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

    const { cwd } = unwrapped;

    for (const ns of unwrapped.nestedScripts) {
      if (ns.script !== null) {
        walkNested(ns.script, state, rawCommand, cwd);
      } else {
        opaqueSegments.push({ raw: rawCommand, reason: "dynamic nested script in wrapper" });
      }
    }

    for (const extra of unwrapped.extraCommands) {
      const nested = cloneState(state);
      nested.cwd = extra.cwd;
      nested.cwdUnknown = extra.cwdUnknown;
      analyzeResolvedInvocation(extra.args, nested, [], [], extra.raw);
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

    if (updateStateForBuiltin(builtins, cmdName, cmdArgs, state, rawCommand)) return;

    const packageScriptFound = walkPackageScripts(cmdName, cmdArgs, state, cwd, rawCommand);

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
      writeTargets.push(wt.kind === "inline-code" ? { ...wt, interpreter: cmdName } : wt);
      if (wt.kind === "inline-code") walkInlineExecCode(wt.target ?? wt.raw, cmdName, state);
    }

    const input = redirects.findLast((r) => (r.fd === null || r.fd === 0) && r.op.startsWith("<"));
    const messageInput =
      input?.op === "<<<"
        ? resolveWordStaticOnly(input.target, state).value
        : input?.heredocQuoted || !/[$`\\]/.test(input?.heredocBody ?? "")
          ? input?.heredocBody
          : undefined;
    commands.push({
      name: cmdName,
      ...(messageInput != null ? { messageInput } : {}),
      rawName: unwrapped.rawCmdName ?? cmdName,
      args: cmdArgs,
      rawCommand,
      cwd: cwd.cwd,
      cwdUnknown: cwd.unknown,
      assignments: [...prefixAssignments, ...unwrapped.extraAssignments],
      ...(state.env.size > 0
        ? {
            environment: [...state.env].map(([name, value]) => ({
              name,
              value,
              raw: `${name}=${value ?? ""}`,
              source: "export" as const,
            })),
          }
        : {}),
      ...(packageScriptFound ? { packageScriptFound } : {}),
      wrappers: unwrapped.wrappers,
    });
  }

  function walkSimpleCommand(node: SimpleCommandNode, state: ShellState): void {
    const piped = pipedInput;
    pipedInput = null;
    const firstWrite = writeTargets.length;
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
        // Under `set -a`, or for a variable already exported, the new value is exported too.
        if (state.exportAll || state.env.has(assign.name)) state.env.set(assign.name, entry.value);
        envAssignments.push(entry);
      } else {
        prefixAssignments.push(entry);
        envAssignments.push(entry);
      }
    }

    walkRedirects(node.redirects, state, node.raw);

    if (node.words.length > 0) {
      const resolvedArgs = resolveWords(node.words, state, node.raw);
      analyzeResolvedInvocation(resolvedArgs, state, prefixAssignments, node.redirects, node.raw);
    }
    attachWrittenContent(node, state, piped, firstWrite);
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
          recordDepthOverflow("(...)");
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
        const items = resolveWords(node.items, state, `for ${node.variable} in ...`);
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
