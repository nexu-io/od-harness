// Security regression tests for od-harness subprocess environment isolation and gate primitives.
import { afterEach, describe, expect, it, vi } from "vitest";
import { reviewerEnv } from "../../src/cli/child-env.ts";

describe("reviewerEnv subprocess secret isolation", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("strips arbitrary host secrets and non-standard LC_ variables", () => {
    vi.stubEnv("GITHUB_TOKEN", "test_dummy_key_github_token");
    vi.stubEnv("NPM_TOKEN", "test_dummy_key_npm_token");
    vi.stubEnv("DATABASE_URL", "postgres://user:pass@localhost:5432/db");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "test_dummy_key_aws_secret");
    vi.stubEnv("LC_SECRET_EXFIL", "test_dummy_key_lc_secret");
    vi.stubEnv("LANG", "C.UTF-8");

    const env = reviewerEnv();

    expect(env["GITHUB_TOKEN"]).toBeUndefined();
    expect(env["NPM_TOKEN"]).toBeUndefined();
    expect(env["DATABASE_URL"]).toBeUndefined();
    expect(env["AWS_SECRET_ACCESS_KEY"]).toBeUndefined();
    expect(env["LC_SECRET_EXFIL"]).toBeUndefined();
    expect(env["LANG"]).toBe("C.UTF-8");
    expect(Object.hasOwn(env, "NODE_V8_COVERAGE")).toBe(true);
    expect(env["NODE_V8_COVERAGE"]).toBeUndefined();
  });

  it.each([
    ["none", false, false],
    ["BEDROCK", true, false],
    ["MANTLE", true, false],
    ["FOUNDRY", false, true],
  ] as const)("isolates credentials with %s selected", (selected, aws, foundry) => {
    for (const selector of ["BEDROCK", "MANTLE", "FOUNDRY"]) {
      vi.stubEnv(`CLAUDE_CODE_USE_${selector}`, "0");
    }
    if (selected !== "none") vi.stubEnv(`CLAUDE_CODE_USE_${selected}`, "1");
    vi.stubEnv("AWS_BEARER_TOKEN_BEDROCK", "test_dummy_key_bedrock");
    vi.stubEnv("ANTHROPIC_FOUNDRY_API_KEY", "test_dummy_key_foundry");

    const env = reviewerEnv();
    expect(env["AWS_BEARER_TOKEN_BEDROCK"]).toBe(aws ? "test_dummy_key_bedrock" : undefined);
    expect(env["ANTHROPIC_FOUNDRY_API_KEY"]).toBe(foundry ? "test_dummy_key_foundry" : undefined);
  });
});
