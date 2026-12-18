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

  it("withholds cloud provider credentials unless the provider selector is enabled", () => {
    vi.stubEnv("CLAUDE_CODE_USE_BEDROCK", "0");
    vi.stubEnv("AWS_BEARER_TOKEN_BEDROCK", "test_dummy_key_bedrock");
    vi.stubEnv("CLAUDE_CODE_USE_FOUNDRY", "");
    vi.stubEnv("ANTHROPIC_FOUNDRY_API_KEY", "test_dummy_key_foundry");

    const disabledEnv = reviewerEnv();
    expect(disabledEnv["AWS_BEARER_TOKEN_BEDROCK"]).toBeUndefined();
    expect(disabledEnv["ANTHROPIC_FOUNDRY_API_KEY"]).toBeUndefined();

    vi.stubEnv("CLAUDE_CODE_USE_BEDROCK", "1");
    const enabledEnv = reviewerEnv();
    expect(enabledEnv["AWS_BEARER_TOKEN_BEDROCK"]).toBe("test_dummy_key_bedrock");
    expect(enabledEnv["ANTHROPIC_FOUNDRY_API_KEY"]).toBeUndefined();
  });
});
