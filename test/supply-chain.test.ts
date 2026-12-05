// pnpm's supply-chain settings are written out in pnpm-workspace.yaml (checked against the pnpm
// version packageManager pins), so they do not depend on pnpm's defaults.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const root = path.resolve(import.meta.dirname, "..");
const read = (file: string): string => readFileSync(path.join(root, file), "utf8");

describe("pnpm-workspace.yaml", () => {
  it("sets the supply-chain settings explicitly", () => {
    const workspace = parse(read("pnpm-workspace.yaml")) as Record<string, unknown>;
    expect(workspace).toMatchObject({
      minimumReleaseAge: 1440,
      minimumReleaseAgeStrict: true,
      trustPolicy: "no-downgrade",
      blockExoticSubdeps: true,
      strictDepBuilds: true,
    });
  });

  it("is read by the pnpm version the settings were checked against", () => {
    const { packageManager } = JSON.parse(read("package.json")) as { packageManager: string };
    expect(packageManager).toBe("pnpm@12.26.0");
    expect(read("pnpm-workspace.yaml")).toContain("pnpm 12.26.0");
  });
});
