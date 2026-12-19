// The doctor --upgrade preview must predict exactly what od/no-process-env reports for a
// launcher fallback. RuleTester runs the same lists through the rule (test/rules).
import { describe, expect, it } from "vitest";
import { launcherFallbacks as preview } from "../../src/cli/upgrade-launchers.ts";
import { launcherFallbacks } from "../rules/no-process-env.cases.ts";

describe("doctor --upgrade launcher preview agrees with od/no-process-env", () => {
  it.each(launcherFallbacks.valid)("accepts %s", (code) => {
    expect(preview("src/case.tsx", code)).toEqual([]);
  });
  it.each(launcherFallbacks.invalid)("flags %s", (code) => {
    expect(preview("src/case.tsx", code)).toEqual([1]);
  });
});
