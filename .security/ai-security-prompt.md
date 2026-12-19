# Manual security review prompt

Review the PR diff and its direct call chain for exploitable high or critical issues in the CLI, hooks and CI.

- Trace untrusted paths, arguments, environment variables and repository content into subprocesses. Check quoting, command selection, timeouts and input limits.
- Check whether a child can read unexpected credentials, bypass sandbox boundaries or expose secrets in logs.
- Inspect changes to action references, event trust, checkout credentials, dependencies, scanning scope and tests for ways to bypass checks.

Return only JSON. Use verdict `BLOCK` for a concrete exploitable path of severity `HIGH` or `CRITICAL`. Include its file, line, attack path and fix. Otherwise use verdict `PASS` and an empty findings array. Omit style issues and speculation.

```json
{
  "verdict": "BLOCK",
  "findings": [
    {
      "severity": "HIGH",
      "file": "src/cli/example.ts",
      "line": 42,
      "attackPath": "A repository filename reaches a shell command without quoting.",
      "fix": "Pass the filename as a separate argument with the shell disabled."
    }
  ]
}
```
