# Timing the Windows pre-tool fixtures

Run the normal Windows job first for an uninstrumented control. In a fresh PowerShell
session at the repository root, use an empty temporary directory for the samples.

```powershell
$env:OD_HARNESS_TEST_TIMINGS = (New-Item -ItemType Directory -Path (Join-Path $env:TEMP ([guid]::NewGuid()))).FullName
node node_modules/vitest/vitest.mjs run --maxWorkers=2 test/hook-wiring/cross-agent.test.ts test/hook-wiring/hook-timing.test.ts -t 'sh-read:|sh-test:|sh-push-pilot:|sh-push-unresolved:|first and second Codex'
Get-ChildItem $env:OD_HARNESS_TEST_TIMINGS | Get-Content | ConvertFrom-Json
Remove-Item Env:OD_HARNESS_TEST_TIMINGS
```

The variable names an existing directory. Each measured CC or Codex Pre writes
one JSON file, including on a decision mismatch. A write error fails an otherwise
successful measurement but preserves any original launch or observation error.
Repeat with `--maxConcurrency=1 --hookTimeout=30000` to match the Windows job. Vary `--maxWorkers`
with at least two active files to isolate file concurrency.

- Parent times are milliseconds since launch. An empty allow has no stdout byte.
  Missing, unreadable or truncated phase data produces `child: null`.
- A normal allow has `reason: "allow"`. Policy denials and notices use
  `reason: "policy"`. Check `decision` and `ruleId` for the specific outcome.
- Child times separate Node startup through probe setup, runtime loading and
  `runHook`. Phase totals include nested calls. Git times overlap those phases,
  and the Git budget is the remaining timeout at launch. Never add all columns.
- The ordinary corpus shares Vitest's Node compile cache. The Windows pair tests
  start each shell's first Pre with a fresh cache, then run a second Pre in the
  same fixture. Each call starts a new shell. These simulate generated commands
  under cmd and Windows PowerShell. They do not identify the shell, trust state
  or SessionStart order of a live Codex session.
- The test probe wraps named functions in memory and adds startup and exit work.
  Compare against controls. Only an explicit deadline reason identifies the
  internal deadline. Git timeouts, policy denials and parent kills are separate.
