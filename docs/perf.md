# Performance hints

Timing is opt-in. Use existing executions. A finding never fails a check, starts another run or posts a PR comment.

## Record a command

Run at the checkout root. Choose a stable ID and a profile identifying the runner pool or machine, project, selection, cache state and concurrency. Use separate profiles for serial and parallel runs, full and changed tests, and cold and warm caches. The live recorder adds the OS, architecture, available CPU count and Node major. Use fresh output paths outside the checkout for every invocation.

```sh
dir=$(mktemp -d)
od-harness perf run check --profile dev32-full-warm --out "$dir/check.json" -- pnpm check
```

The wrapper runs the executable directly, inherits stdio and returns its exit code. A signal exit maps to 128 plus the signal number. A failed command produces no sample. The timer covers child startup through close. To see individual scripts, wrap each existing script call or export their measured spans from the scheduler. Keep dependencies, failure handling and parallelism intact. Do not add parallel spans to obtain wall time.

For file timings, run this **instead of** the normal Vitest invocation. Retain the usual console reporter.

```sh
od-harness perf run test --profile dev32-full-warm --out "$dir/sample.json" \
  --vitest "$dir/files.json" -- pnpm exec vitest run \
  --reporter=default --reporter=json --outputFile="$dir/files.json"
```

Each file spans its reported start to end. The importer skips failed suites, invalid durations, ambiguous duplicate paths and files outside the supplied root. Export separate reports and profiles for projects sharing a file. With no profile, only the file budget applies.

For verify, set `OD_HARNESS_PERF_PROFILE` on the invocation. Optionally set `OD_HARNESS_PERF_OUTPUT` to a fresh sample path. Successful checks and the total are recorded separately. Local IDs include the mode and a digest of changed paths. Use a distinct profile for different check configurations. JSON mode keeps the existing stdout contract and can still save a sample. Never set the same output path for multiple parallel commands.

A custom scheduler can emit one JSON object per run. Include the complete comparable environment in the profile and a unique execution ID in `run`. Durations are milliseconds. Store only stable identifiers, never arguments or command output.

```json
{
  "success": true,
  "profile": "linux-x64-32-node24-full-warm",
  "source": "abcd1234",
  "run": "abcd1234-1",
  "load": "normal",
  "metrics": { "command/build": 5420, "command/test": 12300 }
}
```

## Establish a reference

Use at least three independent successes per metric. Review the generated file and explicitly commit the selected groups as `.harness/perf-baseline.json`. Keep unrelated profiles when refreshing a group. Update the reference after an intentional workload change or a confirmed speedup. A changed job responsibility needs a fresh profile even if the job name stays the same.

```sh
od-harness perf baseline sample-1.json sample-2.json sample-3.json > candidate.json
od-harness perf report --baseline candidate.json current.json
od-harness perf report --base HEAD current.json
```

By default the CLI reads the reference from the merge base with origin/main. An explicit `--base` selects that commit directly. Verify uses its own resolved base. Missing, malformed or incompatible references leave only the file budget. Pass `--json` to report for all findings. Text shows the three largest deltas. A dash as an input path reads stdin.

Import raw Vitest JSON with `--profile`, using `--root` for the original absolute checkout root when replaying elsewhere. Supply `--source` with the measured SHA. Raw imports use the given profile verbatim, so include the OS, architecture, CPU count and Node major. Keep different repositories separate.

```sh
od-harness perf baseline --profile linux32-node24-full --root /build/repo --source abc123 \
  vitest-1.json vitest-2.json vitest-3.json > candidate.json
od-harness perf report --profile linux32-node24-full --root /build/repo --baseline candidate.json vitest-head.json
```

## GitHub Actions

Set the reusable workflow input `timings: true` to record each command in Run gates. The default is false. The job summary includes a JSON sample with command position and a digest, plus simple script labels where available. Match the position to the existing command groups. With a compatible installed CLI the workflow also compares successful samples against the event base and enables verify timings. No additional permissions are required.

The same sample is emitted to the workflow log on one line prefixed `OD_HARNESS_TIMINGS `. The remainder is the JSON object shown in the Step Summary, so `gh run view --log` can collect timings without Step Summary access.

For completed runs, export job and step timestamps to a file and import it like raw Vitest JSON. Specify the runner pool and matrix configuration in the profile. Use the same workflow, event and job responsibilities on both sides.

```sh
gh run view "$id" --json databaseId,attempt,workflowDatabaseId,event,conclusion,startedAt,updatedAt,jobs > run.json
od-harness perf report --profile ubuntu24-4-node24-v2 run.json
```

Workflow elapsed time uses the start and update timestamps, an approximation that can include scheduling delays. Job and step times use their own start and completion timestamps. The last job to finish and total runner minutes provide context. A short aggregation job can depend on much longer jobs. Compare complete runs only, avoiding partial retries.

## Interpret a finding

- A file over 15 seconds always merits investigation. Relative regressions require both a 25% increase and at least 3 extra seconds (10 seconds for CI metrics).
- Each comparison uses medians over distinct runs. Fewer than three current observations are provisional. High or unknown load is flagged. For provisional file comparisons with at least ten files previously taking 500 ms or more, if two thirds slow down by at least 25%, divide current spans by the median slowdown factor for the relative test only. This can hide a real suite-wide slowdown until more runs arrive. Check the command total too.
- Check the suggested experiment against shared state, fixture isolation, output directories and runner cost. Verify the same cases and assertions still run.

With hooks installed, the CLI can pass one hint through PostToolUse to Claude Code, Codex and Antigravity. The hook matches a random marker in the tool result to a private worktree-specific record, consumes it once and renders a fixed message. Missing, superseded or expired markers (two minutes) leave the CLI output as the fallback. The hook does not run tests, read logs or access the network. Use `od-harness init --check` and `od-harness doctor` to check the existing installation.
