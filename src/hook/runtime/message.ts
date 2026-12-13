import { statSync } from "node:fs";
import path from "node:path";
import { readOptional, type HookIO } from "./io.ts";

export function readMessage(
  io: HookIO,
  cwd: string,
  kind: "file" | "commit" | "blob",
  source: string,
): string | null {
  let text: string | null = null;
  try {
    if (kind === "file") {
      if (source.startsWith("~") || /^(?:\\\\|\/\/)/.test(source)) return null;
      const target = path.resolve(cwd, source);
      const stat = statSync(target);
      if (!stat.isFile() || stat.size > 1024 * 1024) return null;
      text = readOptional(target) ?? null;
    } else {
      if (!source || source.startsWith("-")) return null;
      const object = io.git(cwd, ["cat-file", kind, source], [], {
        timeout: io.remaining(),
        env: { GIT_NO_LAZY_FETCH: "1" },
      });
      if (object !== null)
        text = kind === "commit" ? object.slice(object.indexOf("\n\n") + 2) : object;
    }
  } catch {
    // Fail closed without including filesystem or git diagnostics in the message.
    text = null;
  }
  return text;
}
