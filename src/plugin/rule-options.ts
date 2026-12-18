/** Option objects shared by the od rules and the typed Oxlint configuration. */
export interface RuleOptions {
  "no-api-path-literal": {
    prefixes?: string[];
    client?: string;
  };
  "no-cjk-literal": {
    ignoreFields?: string[];
    pattern?: string;
  };
  "no-commented-out-code": never;
  "no-constant-flag": {
    pattern?: string;
  };
  "no-error-message-match": {
    identifierPattern?: string;
    errorPattern?: string;
    trackAliases?: boolean;
  };
  "no-locale-branch": {
    ignoreFields?: string[];
    trackAliases?: boolean;
    aliasPattern?: string;
  };
  "no-process-env": {
    allowLauncherEnv?: boolean;
    /** Defaults to true. Setting false is deprecated. */
    requireLauncherEnvParameter?: boolean;
    registry?: string;
  };
  "no-product-literal": {
    products?: string[];
    accessors?: string[];
  };
  "no-product-token": {
    products?: string[];
    allow?: string[];
  };
  "no-raw-fetch": {
    client?: string;
  };
  "no-raw-storage": {
    wrapper?: string;
  };
  "no-shell-imports-product": {
    shell?: string[];
    product?: string[];
    aliases?: Record<string, string>;
  };
  "no-swallowed-catch": {
    allowPromisifiedProbes?: boolean;
    cleanupCallees?: string[];
  };
  "no-window-bus": {
    allowEvents?: string[];
  };
}
