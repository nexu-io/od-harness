// Write-target and inline-script extraction from shell commands (Plan 2.1.3 & 2.1.2 row 16).
import { joinPaths, pathBasename } from "../paths.ts";
import type { AnalyzedWriteTarget, ResolvedArg } from "./types.ts";

/** Extract write targets and inline code payloads from known file-writing commands. */
export function extractCommandWriteTargets(
  cmdName: string,
  args: readonly ResolvedArg[],
  cwd: string,
  cwdUnknown: boolean,
  rawCommand: string,
): AnalyzedWriteTarget[] {
  const targets: AnalyzedWriteTarget[] = [];

  const pushTarget = (arg: ResolvedArg, recursiveRemovalOrMove = false): void => {
    targets.push({
      kind: "command",
      target: arg.isStatic ? arg.value : null,
      raw: arg.raw,
      cwd,
      cwdUnknown,
      ...(recursiveRemovalOrMove ? { recursiveRemovalOrMove: true } : {}),
      sourceCommand: rawCommand,
    });
  };

  switch (cmdName) {
    case "tee": {
      let afterDashDash = false;
      for (const a of args) {
        if (!afterDashDash && a.value === "--") {
          afterDashDash = true;
          continue;
        }
        if (!afterDashDash && a.value?.startsWith("-") && a.value !== "-") continue;
        if (a.value === "-") continue;
        pushTarget(a);
      }
      break;
    }

    case "touch":
    case "truncate": {
      const valueFlags = new Set(["-t", "-d", "-r", "-s", "--date", "--reference", "--size"]);
      let afterDashDash = false;
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (!a) continue;
        if (!afterDashDash && a.value === "--") {
          afterDashDash = true;
          continue;
        }
        if (!afterDashDash && a.value && valueFlags.has(a.value)) {
          i++;
          continue;
        }
        if (!afterDashDash && a.value?.startsWith("-")) continue;
        pushTarget(a);
      }
      break;
    }

    case "rm":
    case "rmdir":
    case "unlink": {
      let recursive = cmdName === "rmdir";
      let afterDashDash = false;
      for (const a of args) {
        if (!afterDashDash && a.value === "--") {
          afterDashDash = true;
          continue;
        }
        if (!afterDashDash && a.value?.startsWith("-")) {
          if (
            a.value === "--recursive" ||
            (a.value.startsWith("-") && !a.value.startsWith("--") && /[rR]/.test(a.value))
          ) {
            recursive = true;
          }
          continue;
        }
        pushTarget(a, recursive);
      }
      break;
    }

    case "cp":
    case "mv":
    case "install":
    case "ln": {
      let targetDir: ResolvedArg | null = null;
      const positionals: ResolvedArg[] = [];
      let afterDashDash = false;
      const valueFlags = new Set([
        "-t",
        "--target-directory",
        "-S",
        "--suffix",
        "-m",
        "-o",
        "-g",
        "--backup",
      ]);
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (!a) continue;
        if (!afterDashDash && a.value === "--") {
          afterDashDash = true;
          continue;
        }
        if (!afterDashDash && (a.value === "-t" || a.value === "--target-directory")) {
          targetDir = args[i + 1] ?? null;
          i++;
          continue;
        }
        if (!afterDashDash && a.value?.startsWith("--target-directory=")) {
          const dir = a.value.slice("--target-directory=".length);
          targetDir = { value: a.isStatic ? dir : null, raw: a.raw, isStatic: a.isStatic };
          continue;
        }
        if (!afterDashDash && a.value && valueFlags.has(a.value)) {
          i++;
          continue;
        }
        if (!afterDashDash && a.value?.startsWith("-")) continue;
        positionals.push(a);
      }

      if (cmdName === "mv") {
        // Both source and destination count for `mv` (moving a protected file away is deletion).
        for (const p of positionals) pushTarget(p, true);
      }
      if (targetDir) {
        pushTarget(targetDir);
        for (const src of positionals) {
          if (
            targetDir.isStatic &&
            targetDir.value !== null &&
            src.isStatic &&
            src.value !== null
          ) {
            const combined = joinPaths(targetDir.value, pathBasename(src.value));
            pushTarget({ value: combined, raw: `${targetDir.raw}/${src.raw}`, isStatic: true });
          }
        }
      } else if (positionals.length >= 2) {
        const dst = positionals[positionals.length - 1];
        if (dst) {
          pushTarget(dst);
          for (const src of positionals.slice(0, -1)) {
            if (dst.isStatic && dst.value !== null && src.isStatic && src.value !== null) {
              const combined = joinPaths(dst.value, pathBasename(src.value));
              pushTarget({ value: combined, raw: `${dst.raw}/${src.raw}`, isStatic: true });
            }
          }
        }
      }
      break;
    }

    case "dd": {
      for (const a of args) {
        const v = a.value ?? a.raw;
        if (v.startsWith("of=")) {
          const pathVal = a.isStatic && a.value !== null ? a.value.slice(3) : null;
          targets.push({
            kind: "command",
            target: pathVal,
            raw: a.raw,
            cwd,
            cwdUnknown,
            sourceCommand: rawCommand,
          });
        }
      }
      break;
    }

    case "sed": {
      let inPlace = false;
      let hasExplicitScript = false;
      const positionals: ResolvedArg[] = [];
      let afterDashDash = false;
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (!a) continue;
        const v = a.value;
        if (!afterDashDash && v === "--") {
          afterDashDash = true;
          continue;
        }
        if (!afterDashDash && v) {
          if (v === "-i" || v === "--in-place") {
            inPlace = true;
            const nextVal = args[i + 1]?.value;
            if (
              nextVal === "" ||
              (nextVal !== undefined &&
                nextVal !== null &&
                nextVal.startsWith(".") &&
                !nextVal.includes("/") &&
                args.length - i >= 4)
            ) {
              i++;
            }
            continue;
          }
          if (v.startsWith("-i") || v.startsWith("--in-place=")) {
            inPlace = true;
            continue;
          }
          if (v === "-e" || v === "-f" || v === "--expression" || v === "--file") {
            hasExplicitScript = true;
            i++;
            continue;
          }
          if (v.startsWith("-")) continue;
        }
        positionals.push(a);
      }
      if (inPlace) {
        const files = hasExplicitScript ? positionals : positionals.slice(1);
        for (const f of files) pushTarget(f);
      }
      break;
    }

    case "perl": {
      let inPlace = false;
      let hasScript = false;
      const positionals: ResolvedArg[] = [];
      let afterDashDash = false;
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (!a) continue;
        const v = a.value;
        if (!afterDashDash && v === "--") {
          afterDashDash = true;
          continue;
        }
        if (!afterDashDash && v) {
          if (v === "-e" || v === "-E") {
            hasScript = true;
            const code = args[i + 1];
            if (code) {
              targets.push({
                kind: "inline-code",
                target: code.isStatic ? code.value : code.raw,
                raw: code.raw,
                cwd,
                cwdUnknown,
                sourceCommand: rawCommand,
              });
            }
            i++;
            continue;
          }
          if (v.startsWith("-i") || (v.startsWith("-") && !v.startsWith("--") && v.includes("i"))) {
            inPlace = true;
            continue;
          }
          if (v.startsWith("-")) continue;
        }
        positionals.push(a);
      }
      if (inPlace) {
        const files = hasScript ? positionals : positionals.slice(1);
        for (const f of files) pushTarget(f);
      }
      break;
    }

    case "curl": {
      for (let i = 0; i < args.length; i++) {
        const v = args[i]?.value;
        if (v === "-o" || v === "--output") {
          const out = args[i + 1];
          if (out) pushTarget(out);
          i++;
        } else if (v?.startsWith("--output=")) {
          const p = v.slice("--output=".length);
          pushTarget({
            value: args[i]?.isStatic ? p : null,
            raw: args[i]?.raw ?? "",
            isStatic: Boolean(args[i]?.isStatic),
          });
        }
      }
      break;
    }

    case "wget": {
      for (let i = 0; i < args.length; i++) {
        const v = args[i]?.value;
        if (v === "-O" || v === "--output-document") {
          const out = args[i + 1];
          if (out && out.value !== "-") pushTarget(out);
          i++;
        } else if (v?.startsWith("--output-document=")) {
          const p = v.slice("--output-document=".length);
          if (p !== "-") {
            pushTarget({
              value: args[i]?.isStatic ? p : null,
              raw: args[i]?.raw ?? "",
              isStatic: Boolean(args[i]?.isStatic),
            });
          }
        }
      }
      break;
    }

    case "node":
    case "bun": {
      for (let i = 0; i < args.length; i++) {
        const v = args[i]?.value;
        if (v === "-e" || v === "-p" || v === "--eval" || v === "--print") {
          const code = args[i + 1];
          if (code) {
            targets.push({
              kind: "inline-code",
              target: code.isStatic ? code.value : code.raw,
              raw: code.raw,
              cwd,
              cwdUnknown,
              sourceCommand: rawCommand,
            });
          }
          i++;
        } else if (v?.startsWith("--eval=") || v?.startsWith("--print=")) {
          const codeText = v.slice(v.indexOf("=") + 1);
          targets.push({
            kind: "inline-code",
            target: codeText,
            raw: args[i]?.raw ?? "",
            cwd,
            cwdUnknown,
            sourceCommand: rawCommand,
          });
        }
      }
      break;
    }

    case "python":
    case "python3":
    case "ruby": {
      const codeFlag = cmdName === "ruby" ? "-e" : "-c";
      for (let i = 0; i < args.length; i++) {
        const v = args[i]?.value;
        if (v === codeFlag) {
          const code = args[i + 1];
          if (code) {
            targets.push({
              kind: "inline-code",
              target: code.isStatic ? code.value : code.raw,
              raw: code.raw,
              cwd,
              cwdUnknown,
              sourceCommand: rawCommand,
            });
          }
          i++;
        }
      }
      break;
    }

    case "deno": {
      if (args[0]?.value === "eval") {
        const codeArgs = args.slice(1).filter((a) => !a.value?.startsWith("-"));
        for (const code of codeArgs) {
          targets.push({
            kind: "inline-code",
            target: code.isStatic ? code.value : code.raw,
            raw: code.raw,
            cwd,
            cwdUnknown,
            sourceCommand: rawCommand,
          });
        }
      }
      break;
    }

    default:
      break;
  }

  return targets;
}
