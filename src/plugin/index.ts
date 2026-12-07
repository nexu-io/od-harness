// The `od` rule plugin. ESLint plugin format; Oxlint loads it through `jsPlugins`, ESLint through
// `plugins: { od }`. Rules only use the API both runners implement (see docs/decisions/0001).
import { noApiPathLiteral } from "./rules/no-api-path-literal.ts";
import { noCjkLiteral } from "./rules/no-cjk-literal.ts";
import { noCommentedOutCode } from "./rules/no-commented-out-code.ts";
import { noConstantFlag } from "./rules/no-constant-flag.ts";
import { noErrorMessageMatch } from "./rules/no-error-message-match.ts";
import { noLocaleBranch } from "./rules/no-locale-branch.ts";
import { noProcessEnv } from "./rules/no-process-env.ts";
import { noProductLiteral } from "./rules/no-product-literal.ts";
import { noProductToken } from "./rules/no-product-token.ts";
import { noRawFetch } from "./rules/no-raw-fetch.ts";
import { noRawStorage } from "./rules/no-raw-storage.ts";
import { noShellImportsProduct } from "./rules/no-shell-imports-product.ts";
import { noSwallowedCatch } from "./rules/no-swallowed-catch.ts";
import { noWindowBus } from "./rules/no-window-bus.ts";
import type { Plugin, PluginRule } from "./public-types.ts";
import type { RuleOptions } from "./rule-options.ts";
import { VERSION } from "./version.ts";

export type { Plugin, PluginRule, RuleContextLike, RuleMeta } from "./public-types.ts";
export { VERSION };

const plugin: Plugin = {
  meta: { name: "od", version: VERSION },
  rules: {
    // platform-boundary
    "no-product-literal": noProductLiteral,
    "no-product-token": noProductToken,
    "no-shell-imports-product": noShellImportsProduct,
    // base
    "no-locale-branch": noLocaleBranch,
    "no-raw-storage": noRawStorage,
    "no-swallowed-catch": noSwallowedCatch,
    "no-raw-fetch": noRawFetch,
    "no-api-path-literal": noApiPathLiteral,
    "no-window-bus": noWindowBus,
    "no-process-env": noProcessEnv,
    "no-error-message-match": noErrorMessageMatch,
    "no-cjk-literal": noCjkLiteral,
    "no-constant-flag": noConstantFlag,
    "no-commented-out-code": noCommentedOutCode,
  } satisfies Record<keyof RuleOptions, PluginRule>,
};

export default plugin;
