import { statSync } from "node:fs";
import path from "node:path";
import { readOptional, type HookIO } from "./io.ts";

const OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const IDENTITY = /^[^<>]*<[^<>]*> -?\d+ [+-]\d{4}$/;

function commitMessage(object: string): string | null {
  const separator = object.indexOf("\n\n");
  if (separator < 0 || object.includes("\0")) return null;
  const headers = object.slice(0, separator).split("\n");
  const tree = headers[0]?.match(/^tree (.+)$/)?.[1];
  if (!tree || !OBJECT_ID.test(tree)) return null;
  let index = 1;
  while (headers[index]?.startsWith("parent ")) {
    const parent = headers[index++]?.slice("parent ".length);
    if (!parent || parent.length !== tree.length || !OBJECT_ID.test(parent)) return null;
  }
  for (const key of ["author ", "committer "]) {
    const header = headers[index++];
    if (!header?.startsWith(key) || !IDENTITY.test(header.slice(key.length))) return null;
  }
  // Extra headers such as gpgsig and mergetag can span space-prefixed lines.
  let continuation = false;
  for (; index < headers.length; index++) {
    const line = headers[index] ?? "";
    if (continuation && line.startsWith(" ")) continue;
    if (!/^\S+ /.test(line) || /^(?:tree|parent|author|committer) /.test(line)) return null;
    continuation = true;
  }
  return object.slice(separator + 2);
}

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
        env: { GIT_NO_LAZY_FETCH: "1" },
      });
      if (object !== null) text = kind === "commit" ? commitMessage(object) : object;
    }
  } catch {
    // Fail closed without including filesystem or git diagnostics in the message.
    text = null;
  }
  return text;
}
