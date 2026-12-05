export function configEntries(output: string): [string, string | null][] {
  return output
    .split("\0")
    .filter(Boolean)
    .map((item) => {
      const separator = item.indexOf("\n");
      return separator === -1
        ? [item, null]
        : [item.slice(0, separator), item.slice(separator + 1)];
    });
}
