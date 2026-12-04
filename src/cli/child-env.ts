// The environment of the git processes od-harness starts with extra variables: the parent's
// environment plus those. The one module in src/ that reads process.env (exempted from
// od/no-process-env in .oxlintrc.json): od-harness declares no variables of its own.
export function childEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  return { ...process.env, ...extra };
}
