import { availableParallelism } from "node:os";

// This module is exempt from od/no-process-env because it bridges hook and subprocess environment variables.
export function childEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  return { ...process.env, ...extra };
}

// Platform runtime: executable lookup, user/config discovery, temp files and locale.
// List actual locale categories so arbitrary LC_-prefixed secrets stay in the parent.
const reviewerKeys = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "LC_MESSAGES",
  "LC_COLLATE",
  "LC_MONETARY",
  "LC_NUMERIC",
  "LC_TIME",
  "LC_ADDRESS",
  "LC_IDENTIFICATION",
  "LC_MEASUREMENT",
  "LC_NAME",
  "LC_PAPER",
  "LC_TELEPHONE",
  // API key, bearer/OAuth login, credential directory, and API/gateway routing:
  // https://code.claude.com/docs/en/env-vars
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CONFIG_DIR",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
  // Maps the reviewer's `--model sonnet` alias on gateways and cloud providers.
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  // Network routing, CA trust and client TLS identity:
  // https://code.claude.com/docs/en/network-config
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "CLAUDE_CODE_CERT_STORE",
  "CLAUDE_CODE_CLIENT_CERT",
  "CLAUDE_CODE_CLIENT_KEY",
  "CLAUDE_CODE_CLIENT_KEY_PASSPHRASE",
];

// Each provider switch enables only its endpoint, account/region selection and Claude credentials.
// Cloud SDKs can use the user's configured profile or workload identity.
// https://code.claude.com/docs/en/env-vars
const reviewerProviders = {
  CLAUDE_CODE_USE_BEDROCK: [
    "ANTHROPIC_BEDROCK_BASE_URL",
    "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
    "AWS_PROFILE",
    "AWS_REGION",
    "AWS_BEARER_TOKEN_BEDROCK",
  ],
  CLAUDE_CODE_USE_MANTLE: [
    "ANTHROPIC_BEDROCK_MANTLE_BASE_URL",
    "CLAUDE_CODE_SKIP_MANTLE_AUTH",
    "AWS_REGION",
    "AWS_PROFILE",
    "AWS_BEARER_TOKEN_BEDROCK",
  ],
  CLAUDE_CODE_USE_VERTEX: [
    "ANTHROPIC_VERTEX_BASE_URL",
    "ANTHROPIC_VERTEX_PROJECT_ID",
    "CLOUD_ML_REGION",
    "CLAUDE_CODE_SKIP_VERTEX_AUTH",
  ],
  CLAUDE_CODE_USE_FOUNDRY: [
    "ANTHROPIC_FOUNDRY_BASE_URL",
    "ANTHROPIC_FOUNDRY_RESOURCE",
    "ANTHROPIC_FOUNDRY_API_KEY",
    "ANTHROPIC_FOUNDRY_AUTH_TOKEN",
    "CLAUDE_CODE_SKIP_FOUNDRY_AUTH",
  ],
  CLAUDE_CODE_USE_ANTHROPIC_AWS: [
    "ANTHROPIC_AWS_BASE_URL",
    "ANTHROPIC_AWS_WORKSPACE_ID",
    "ANTHROPIC_AWS_API_KEY",
    "AWS_PROFILE",
    "AWS_REGION",
  ],
  CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD: [
    "ANTHROPIC_GOOGLE_CLOUD_BASE_URL",
    "ANTHROPIC_GOOGLE_CLOUD_WORKSPACE_ID",
    "ANTHROPIC_GOOGLE_CLOUD_LOCATION",
    "ANTHROPIC_GOOGLE_CLOUD_PROJECT",
  ],
};

export function reviewerEnv(): NodeJS.ProcessEnv {
  const keys = [...reviewerKeys];
  if (process.platform === "win32") {
    // Windows command/shim lookup, system libraries and per-user config directories.
    keys.push("SystemRoot", "ComSpec", "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA");
  }
  for (const [selector, providerKeys] of Object.entries(reviewerProviders)) {
    keys.push(selector);
    if (/^(?:1|true|yes|on)$/i.test(process.env[selector] ?? "")) keys.push(...providerKeys);
  }
  // Node automatically copies the parent's coverage directory unless this is an own property.
  const env: NodeJS.ProcessEnv = { NODE_V8_COVERAGE: undefined };
  for (const key of keys) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

export function isGitHubActions(): boolean {
  return process.env.GITHUB_ACTIONS === "true";
}

function enabled(value: string | undefined): boolean {
  return !/^(?:|0|false|no|off)$/i.test(value?.trim() ?? "");
}

export function inCI(): boolean {
  return enabled(process.env.CI) || enabled(process.env.GITHUB_ACTIONS);
}

export function verifySlotEnv(): {
  bypass: boolean;
  capacity: string | undefined;
  directory: string | undefined;
} {
  return {
    bypass: inCI() || process.env["OD_HARNESS_NO_SLOT"] === "1",
    capacity: process.env["OD_HARNESS_VERIFY_SLOTS"],
    directory: process.env["OD_HARNESS_SLOT_DIR"],
  };
}

export function verifyThrottleEnv(
  activeSlots: number,
  ncpu: number = availableParallelism(),
): Record<string, string> {
  if (activeSlots <= 1) return {};
  const perSlot = Math.max(2, Math.floor(ncpu / activeSlots));
  const vitestWorkers = Math.max(2, Math.min(4, perSlot));
  const defaults = {
    GOMAXPROCS: String(perSlot),
    RAYON_NUM_THREADS: String(perSlot),
    UV_THREADPOOL_SIZE: String(perSlot),
    VITEST_MAX_WORKERS: String(vitestWorkers),
    PNPM_WORKSPACE_CONCURRENCY: String(Math.min(3, perSlot)),
  };
  return Object.fromEntries(
    Object.entries(defaults).filter(([name]) => process.env[name] === undefined),
  );
}

export function hookEnv(): {
  kubeConfigOverride: boolean;
  externalKubeDiff: boolean;
  externalKubeEditor: boolean;
  helmOverride: boolean;
  claudeProjectDir: string | undefined;
  claudeCodeTmpdir: string | undefined;
} {
  return {
    externalKubeDiff: Boolean(process.env["KUBECTL_EXTERNAL_DIFF"]),
    externalKubeEditor: Boolean(
      process.env["KUBE_EDITOR"] || process.env["EDITOR"] || process.env["VISUAL"],
    ),
    kubeConfigOverride: Boolean(process.env["KUBECONFIG"] || process.env["KUBERC"]),
    helmOverride: Boolean(process.env["HELM_KUBEAPISERVER"] || process.env["HELM_KUBECONTEXT"]),
    claudeProjectDir: process.env["CLAUDE_PROJECT_DIR"],
    // Temporary directory Claude Code gives sandboxed shell commands (docs/sandbox.md).
    claudeCodeTmpdir: process.env["CLAUDE_CODE_TMPDIR"],
  };
}

export function hookLogMode(): string | undefined {
  return process.env["OD_HARNESS_HOOK_LOG"];
}

export function claudeConfigDir(): string | undefined {
  return process.env["CLAUDE_CONFIG_DIR"];
}
