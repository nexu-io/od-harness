import { readProjectFile } from "./agent-project.ts";

function matcher(pattern: string): RegExp {
  const directory = pattern.endsWith("/");
  const stem = directory ? pattern.slice(0, -1) : pattern;
  if (stem === "/**" || stem === "**") return /^/;
  const start = stem.includes("/") ? "^" : "(?:^|/)";
  const glob = stem.replace(/^\//, "").replace(/\*\*\/|\/\*\*$|\*+|\?|[\\.^$|+(){}]/g, (part) => {
    if (part === "**/") return "(?:.*/)?";
    if (part === "/**") return "/.*";
    if (part.startsWith("*")) return "[^/]*";
    if (part === "?") return "[^/]";
    return `\\${part}`;
  });
  const leaf = stem.split("/").at(-1) ?? "";
  const end = directory ? "/" : /[*?]/.test(leaf) ? "$" : "(?:/.*)?$";
  return new RegExp(`${start}${glob}${end}`);
}

export function checkCodeowners(root: string, files: string[]): string[] {
  for (const file of [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"]) {
    const content = readProjectFile(root, file);
    if (content === undefined) continue;
    if (Buffer.byteLength(content) >= 3 * 1024 * 1024)
      return [`${file} must be smaller than 3 MiB.`];
    const rules: { matches: RegExp; owned: boolean }[] = [];
    for (const line of content.split(/\r?\n/)) {
      const [pattern, ...owners] = (line.split(/(?:^|\s)#/, 1)[0] ?? "").trim().split(/\s+/);
      if (!pattern || /^[!#]|[[\]\\]/.test(pattern)) continue;
      if (!owners.every((owner) => /^@[\w-]+(?:\/[\w-]+)?$|^[^@\s]+@[^@\s]+$/.test(owner)))
        continue;
      rules.push({ matches: matcher(pattern), owned: owners.length > 0 });
    }
    return files.flatMap((generated) =>
      rules.findLast(({ matches }) => matches.test(generated))?.owned
        ? []
        : [`${file} has no effective owner for ${generated}.`],
    );
  }
  return ["Add CODEOWNERS entries for the generated files."];
}
