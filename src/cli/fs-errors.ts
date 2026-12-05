// Errors that Node.js file system calls throw.

/** The `code` of a Node.js system error (`ENOENT`, `ELOOP`, `EACCES`, …), or undefined. */
export function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" ? code : undefined;
}
