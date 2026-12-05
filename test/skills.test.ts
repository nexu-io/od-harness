import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it.each(["od-pre-pr-review", "od-feature-intake"])("%s fits the shared skill budget", (name) => {
  const skill = readFileSync(new URL(`../skills/${name}/SKILL.md`, import.meta.url));
  expect(skill.byteLength).toBeLessThanOrEqual(6_000);
  expect(skill.toString("utf8").replace(/\n$/, "").split("\n").length).toBeLessThanOrEqual(150);
});
