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
      let cpRecursive = false;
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
        if (!afterDashDash && a.value?.startsWith("-t") && a.value.length > 2) {
          const dir = a.value.slice(2);
          targetDir = { value: a.isStatic ? dir : null, raw: a.raw, isStatic: a.isStatic };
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
        if (!afterDashDash && a.value?.startsWith("-")) {
          if (
            cmdName === "cp" &&
            (a.value === "--recursive" ||
              a.value === "--archive" ||
              (!a.value.startsWith("--") && /[rRa]/.test(a.value.slice(1))))
          ) {
            cpRecursive = true;
          }
          continue;
        }
        positionals.push(a);
      }

      if (cmdName === "mv") {
        // Both source and destination count for `mv` (moving a protected file away is deletion).
        for (const p of positionals) pushTarget(p, true);
      }
      if (targetDir) {
        pushTarget(targetDir, cpRecursive);
        for (const src of positionals) {
          if (
            targetDir.isStatic &&
            targetDir.value !== null &&
            src.isStatic &&
            src.value !== null
          ) {
            const combined = joinPaths(targetDir.value, pathBasename(src.value));
            pushTarget(
              { value: combined, raw: `${targetDir.raw}/${src.raw}`, isStatic: true },
              cpRecursive,
            );
          }
        }
      } else if (positionals.length >= 2) {
        const dst = positionals[positionals.length - 1];
        if (dst) {
          pushTarget(dst, cpRecursive);
          for (const src of positionals.slice(0, -1)) {
            if (dst.isStatic && dst.value !== null && src.isStatic && src.value !== null) {
              const combined = joinPaths(dst.value, pathBasename(src.value));
              pushTarget(
                { value: combined, raw: `${dst.raw}/${src.raw}`, isStatic: true },
                cpRecursive,
              );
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
          if (v.startsWith("--in-place=")) {
            inPlace = true;
            continue;
          }
          if (v === "-e" || v === "-f" || v === "--expression" || v === "--file") {
            hasExplicitScript = true;
            i++;
            continue;
          }
          if (
            v.startsWith("--expression=") ||
            v.startsWith("--file=") ||
            (v.startsWith("-e") && v.length > 2) ||
            (v.startsWith("-f") && v.length > 2)
          ) {
            hasExplicitScript = true;
            continue;
          }
          if (v.startsWith("-") && !v.startsWith("--") && v.slice(1).includes("i")) {
            inPlace = true;
            if (v.endsWith("i")) {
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
            }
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
          if ((v.startsWith("-e") || v.startsWith("-E")) && v.length > 2) {
            hasScript = true;
            targets.push({
              kind: "inline-code",
              target: v.slice(2),
              raw: a.raw,
              cwd,
              cwdUnknown,
              sourceCommand: rawCommand,
            });
            continue;
          }
          if (v.startsWith("-i") || (v.startsWith("-") && !v.startsWith("--") && v.includes("i"))) {
            inPlace = true;
          }
          if (v.startsWith("-") && !v.startsWith("--") && (v.endsWith("e") || v.endsWith("E"))) {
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
        } else if (v?.startsWith("-o") && v.length > 2) {
          const p = v.slice(2);
          pushTarget({
            value: args[i]?.isStatic ? p : null,
            raw: args[i]?.raw ?? "",
            isStatic: Boolean(args[i]?.isStatic),
          });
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
        } else if (v?.startsWith("-O") && v.length > 2 && v !== "-O-") {
          const p = v.slice(2);
          pushTarget({
            value: args[i]?.isStatic ? p : null,
            raw: args[i]?.raw ?? "",
            isStatic: Boolean(args[i]?.isStatic),
          });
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
        if (
          v === "-e" ||
          v === "-p" ||
          v === "--eval" ||
          v === "--print" ||
          (v !== null &&
            v !== undefined &&
            v.startsWith("-") &&
            !v.startsWith("--") &&
            (v.endsWith("e") || v.endsWith("p")) &&
            /^[ep]+$/.test(v.slice(1)))
        ) {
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
        } else if ((v?.startsWith("-e") || v?.startsWith("-p")) && v.length > 2) {
          targets.push({
            kind: "inline-code",
            target: v.slice(2),
            raw: args[i]?.raw ?? "",
            cwd,
            cwdUnknown,
            sourceCommand: rawCommand,
          });
        }
      }
      break;
    }

    case "ruby": {
      for (let i = 0; i < args.length; i++) {
        const v = args[i]?.value;
        if (v === "-e" || (v && v.startsWith("-") && !v.startsWith("--") && v.endsWith("e"))) {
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
        } else if (v?.startsWith("-e") && v.length > 2) {
          targets.push({
            kind: "inline-code",
            target: v.slice(2),
            raw: args[i]?.raw ?? "",
            cwd,
            cwdUnknown,
            sourceCommand: rawCommand,
          });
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

    default: {
      if (/^python(?:\d+(?:\.\d+)*)?$/i.test(cmdName)) {
        const pyBoolFlagsRe = /^[BbdEhiIqsSuv]+$/;
        for (let i = 0; i < args.length; i++) {
          const v = args[i]?.value;
          if (!v) continue;
          if (v === "--") break;
          if (v === "-W" || v === "-X") {
            i++;
            continue;
          }
          if (
            v === "-c" ||
            (v.startsWith("-") &&
              !v.startsWith("--") &&
              v.endsWith("c") &&
              pyBoolFlagsRe.test(v.slice(1, -1)))
          ) {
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
            break;
          }
          if (v.startsWith("-c") && v.length > 2) {
            targets.push({
              kind: "inline-code",
              target: v.slice(2),
              raw: args[i]?.raw ?? "",
              cwd,
              cwdUnknown,
              sourceCommand: rawCommand,
            });
            break;
          }
          const cIdx = v.startsWith("-") && !v.startsWith("--") ? v.indexOf("c", 1) : -1;
          if (cIdx > 1 && pyBoolFlagsRe.test(v.slice(1, cIdx))) {
            targets.push({
              kind: "inline-code",
              target: v.slice(cIdx + 1),
              raw: args[i]?.raw ?? "",
              cwd,
              cwdUnknown,
              sourceCommand: rawCommand,
            });
            break;
          }
        }
      }
      break;
    }
  }

  return targets;
}
