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

// `cat-file --batch` declares the object size, so a body cut short (for example
// one that lost its trailing Co-Authored-By line) differs from a short body.
function batchObject(output: string | null, kind: "commit" | "blob"): string | null {
  const end = output?.indexOf("\n") ?? -1;
  if (!output || end < 0) return null;
  const header = output.slice(0, end).match(/^([a-f0-9]+) (\S+) (\d+)$/);
  if (!header?.[1] || !OBJECT_ID.test(header[1]) || header[2] !== kind) return null;
  const body = output.slice(end + 1);
  if (!body.endsWith("\n")) return null;
  const content = body.slice(0, -1);
  return Buffer.byteLength(content, "utf8") === Number(header[3]) ? content : null;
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
      if (!source || source.startsWith("-") || /[\0\r\n]/.test(source)) return null;
      // Peel tags like `cat-file <kind>` did. After a colon (`rev:path`,
      // `:/regex`) the rest is a path or pattern, so a suffix would change it.
      const query = source.includes(":") ? source : `${source}^{${kind}}`;
      const object = batchObject(
        io.git(cwd, ["cat-file", "--batch"], [], {
          env: { GIT_NO_LAZY_FETCH: "1" },
          input: `${query}\n`,
        }),
        kind,
      );
      if (object !== null) text = kind === "commit" ? commitMessage(object) : object;
    }
  } catch {
    // Fail closed without including filesystem or git diagnostics in the message.
    text = null;
  }
  return text;
}
