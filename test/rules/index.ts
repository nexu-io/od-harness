import type { RuleCases } from "./case-helpers.ts";
import { cases as noApiPathLiteral } from "./no-api-path-literal.cases.ts";
import { cases as noCjkLiteral } from "./no-cjk-literal.cases.ts";
import { cases as noCommentedOutCode } from "./no-commented-out-code.cases.ts";
import { cases as noConstantFlag } from "./no-constant-flag.cases.ts";
import { cases as noErrorMessageMatch } from "./no-error-message-match.cases.ts";
import { cases as noLocaleBranch } from "./no-locale-branch.cases.ts";
import { cases as noProcessEnv } from "./no-process-env.cases.ts";
import { cases as noProductLiteral } from "./no-product-literal.cases.ts";
import { cases as noProductToken } from "./no-product-token.cases.ts";
import { cases as noRawFetch } from "./no-raw-fetch.cases.ts";
import { cases as noRawStorage } from "./no-raw-storage.cases.ts";
import { cases as noShellImportsProduct } from "./no-shell-imports-product.cases.ts";
import { cases as noSwallowedCatch } from "./no-swallowed-catch.cases.ts";
import { cases as noWindowBus } from "./no-window-bus.cases.ts";

/** Every od/* rule and its cases. test/plugin.test.ts checks this covers every rule. */
export const ruleCases: Record<string, RuleCases> = {
  "no-api-path-literal": noApiPathLiteral,
  "no-cjk-literal": noCjkLiteral,
  "no-commented-out-code": noCommentedOutCode,
  "no-constant-flag": noConstantFlag,
  "no-error-message-match": noErrorMessageMatch,
  "no-locale-branch": noLocaleBranch,
  "no-process-env": noProcessEnv,
  "no-product-literal": noProductLiteral,
  "no-product-token": noProductToken,
  "no-raw-fetch": noRawFetch,
  "no-raw-storage": noRawStorage,
  "no-shell-imports-product": noShellImportsProduct,
  "no-swallowed-catch": noSwallowedCatch,
  "no-window-bus": noWindowBus,
};
