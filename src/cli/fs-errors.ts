// Errors that Node.js file system calls throw.

/** The `code` of a Node.js system error (`ENOENT`, `ELOOP`, `EACCES`, …), or undefined. */
export function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" ? code : undefined;
}

/**
 * One line for a failed system call, such as a file that cannot be read or a directory where a
 * file belongs, or null when `error` is something else (a bug, whose stack is worth printing).
 */
export function systemErrorLine(error: unknown): string | null {
  if (!(error instanceof Error) || errorCode(error) === undefined) return null;
  if (typeof (error as { syscall?: unknown }).syscall !== "string") return null;
  return `${error.message.split("\n")[0]}. Fix that path (its permissions, or a directory where a file belongs) and run od-harness again.`;
}
