// This module is exempt from od/no-process-env because it bridges hook and subprocess environment variables.
export function childEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  return { ...process.env, ...extra };
}

export function isGitHubActions(): boolean {
  return process.env.GITHUB_ACTIONS === "true";
}

export function hookEnv(): { claudeProjectDir: string | undefined; stopBase: string | undefined } {
  return {
    claudeProjectDir: process.env["CLAUDE_PROJECT_DIR"],
    stopBase: process.env["OD_HARNESS_BASE"],
  };
}
