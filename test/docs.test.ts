// Instructions in the documentation that must keep working: Node 25 and later ship no corepack,
// so the development setup installs pnpm itself, at the version packageManager pins.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "..");
const read = (file: string): string => readFileSync(path.join(root, file), "utf8");
const docs = [
  "README.md",
  "AGENTS.md",
  ...readdirSync(path.join(root, "docs"), { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".md") && !file.startsWith("upstream"))
    .map((file) => `docs/${file}`),
];

describe("development instructions", () => {
  it.each(docs)("%s does not depend on corepack to run pnpm", (file) => {
    const lines = read(file).split("\n");
    expect(lines.filter((line) => /^\s*(?:\$ )?corepack pnpm\b/.test(line))).toEqual([]);
  });

  it("README installs the pnpm version packageManager pins", () => {
    const { packageManager } = JSON.parse(read("package.json")) as { packageManager: string };
    expect(read("README.md")).toContain(`npm install --global ${packageManager}`);
  });
});
