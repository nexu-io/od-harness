import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const root = path.resolve(import.meta.dirname, "../skills");
const files = globSync("*/SKILL.md", { cwd: root }).toSorted();
const allowedFields = new Set([
  "name",
  "description",
  "license",
  "compatibility",
  "metadata",
  "allowed-tools",
]);

it("keeps every packaged skill file LF-only", () => {
  // `/skills/** -text` disables Git normalization, so a CRLF edit would ship as is.
  for (const file of globSync("**/*", { cwd: root, withFileTypes: true })) {
    if (!file.isFile()) continue;
    const full = path.join(file.parentPath, file.name);
    expect(readFileSync(full, "utf8").includes("\r\n"), full).toBe(false);
  }
});

it("ships both OpenDesign skills", () => {
  expect(files).toContain(path.join("od-feature-intake", "SKILL.md"));
  expect(files).toContain(path.join("od-pre-pr-review", "SKILL.md"));
});

describe.each(files)("%s", (file) => {
  const skill = readFileSync(path.join(root, file));
  const lines = skill
    .toString("utf8")
    .replace(/\r?\n$/, "")
    .split(/\r?\n/);

  it("fits the shared skill budget", () => {
    expect(skill.byteLength).toBeLessThanOrEqual(6_000);
    expect(lines.length).toBeLessThanOrEqual(150);
  });

  it("has Agent Skills frontmatter", () => {
    expect(lines[0]).toBe("---");
    const end = lines.indexOf("---", 1);
    expect(end, "frontmatter must have a closing delimiter").toBeGreaterThan(1);
    const metadata = parse(lines.slice(1, end).join("\n"), {
      strict: true,
      uniqueKeys: true,
    }) as Record<string, unknown> | null;
    assert(
      metadata && typeof metadata === "object" && !Array.isArray(metadata),
      "Expected a YAML mapping",
    );
    expect(metadata.name).toBe(path.dirname(file));
    const { description } = metadata;
    assert(
      typeof description === "string" && description.trim(),
      "Expected a non-empty description",
    );
    expect([...description].length).toBeLessThanOrEqual(300);
    expect(Object.keys(metadata).filter((key) => !allowedFields.has(key))).toEqual([]);
    expect(metadata.metadata).toMatchObject({ "generated-by": "od-harness" });
  });
});
