import type { AllowWarnDeny, DummyRuleMap, OxlintOverride, Oxlintrc } from "oxlint";
import type { RuleOptions } from "./plugin/rule-options.ts";

type Rules = DummyRuleMap & {
  [Name in keyof RuleOptions as `od/${Name}`]?:
    | AllowWarnDeny
    | [AllowWarnDeny]
    | (RuleOptions[Name] extends never ? never : [AllowWarnDeny, RuleOptions[Name]]);
};

interface Override extends OxlintOverride {
  rules?: Rules;
}

/** The root .oxlintrc.json configuration, with typed options for the od rules. */
export interface OxlintConfig extends Oxlintrc {
  rules?: Rules;
  overrides?: Override[];
}

/** Preset paths for `extends` in a repository-root .oxlintrc.json. */
export const presets = {
  base: "./node_modules/@opendesignai/harness/presets/base.json",
  "node-runtime": "./node_modules/@opendesignai/harness/presets/node-runtime.json",
  "test-http": "./node_modules/@opendesignai/harness/presets/test-http.json",
  "platform-boundary": "./node_modules/@opendesignai/harness/presets/platform-boundary.json",
  product: "./node_modules/@opendesignai/harness/presets/product.json",
  "react-compiler": "./node_modules/@opendesignai/harness/presets/react-compiler.json",
  "strict-types": "./node_modules/@opendesignai/harness/presets/strict-types.json",
  testing: "./node_modules/@opendesignai/harness/presets/testing.json",
  "type-aware": "./node_modules/@opendesignai/harness/presets/type-aware.json",
} as const;
