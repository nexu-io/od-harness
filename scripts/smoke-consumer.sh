#!/usr/bin/env bash
# Exercise the published consumer lock and proposed upgrade in disposable, frozen installs.
set -eo pipefail
manager=${1:?npm or pnpm}
version=${2:?published version}
case "$version" in
  0.4.0-alpha.0) sri='sha512-NyNUHziG6MxbRF6ei8l8AyiC5sCUIA8f9OZbnZbqgwBbAbIAVz9uVoxmugGxjNAb6c5lCUzFOM0t4ARy4JMaRg==' ;;
  0.7.0-alpha.2) sri='sha512-1eaGODP83dlzonmELaS5ydNo9svYBiSLmQTYs/tZLJtbaDSOa9F+nwgs8SFqsB93QXNC4vB/L7f7SexlkEbl3g==' ;;
  *) exit 1 ;;
esac
root=$PWD
work=$(mktemp -d)
trap 'cd "$root" && rm -rf "$work"' EXIT
node --input-type=module <<'JS' > "$work/gate.sh"
import { readFileSync } from "node:fs";
import { parse } from "yaml";
const workflow = parse(readFileSync(".github/workflows/gates.yml", "utf8"));
const gate = workflow.jobs["harness-gates"].steps.find(step => step.name === "Run gates");
if (!gate?.run) throw new Error("Missing reusable gate");
console.log(gate.run);
JS
mkdir "$work/app"
cd "$work/app"
cat > package.json <<JSON
{"name":"consumer","packageManager":"pnpm@12.26.0","private":true,"license":"Apache-2.0","devDependencies":{
  "@opendesignai/harness":"$version","oxlint":"1.96.0","oxlint-tsgolint":"7.0.2009"}}
JSON
if [[ "$manager" == npm ]]; then
  npm install --package-lock-only --ignore-scripts --no-audit --no-fund
  [[ "$(node -p 'require("./package-lock.json").packages["node_modules/@opendesignai/harness"].integrity')" == "$sri" ]] || exit 1
  npm ci --ignore-scripts --no-audit --no-fund
elif [[ "$manager" == pnpm ]]; then
  pnpm install --lockfile-only --ignore-scripts
  grep -F -A1 "'@opendesignai/harness@$version':" pnpm-lock.yaml | grep -F "$sri" >/dev/null
  pnpm install --frozen-lockfile --ignore-scripts
else
  exit 1
fi
git init -q
echo node_modules/ > .gitignore
mkdir .harness
echo '{"verify":{"clones":true,"unused":true}}' > .harness/config.json
cat > .oxlintrc.json <<'JSON'
{"extends":["./node_modules/@opendesignai/harness/presets/base.json"],
 "rules":{"od/no-raw-storage":["error",{"wrapper":"storage.ts"}]}}
JSON
# Give the clone scanner enough tokens for a real scan in both snapshots.
cat > index.ts <<'TS'
export function summarize(values: number[]) {
  let total = 0;
  let high = 0;
  let low = 0;
  for (const value of values) {
    if (value > 0) {
      high += 1;
      total += value;
    } else if (value < 0) {
      low += 1;
      total -= value * 2;
    } else {
      total += 1;
    }
  }
  return {
    total,
    high,
    low,
    count: values.length,
    average: values.length ? total / values.length : 0,
  };
}
TS
git add .
git -c user.name=Consumer -c user.email=consumer@example.invalid commit -qm fixture
export MANAGER="$manager" HARNESS_BASE_REF
HARNESS_BASE_REF=$(git rev-parse HEAD)
export HARNESS_LINT_SCOPE=true HARNESS_LINT=true HARNESS_SIZE=true HARNESS_RATCHET=true
export HARNESS_CLONES=false HARNESS_UNUSED=false HARNESS_COMMANDS=""
export GITHUB_STEP_SUMMARY="$work/summary"
[[ "$(node node_modules/@opendesignai/harness/dist/cli.mjs --version)" == "$version" ]] || exit 1
node --input-type=module <<'JS'
import { spawnSync } from "node:child_process";
import { hookCommand } from "@opendesignai/harness/hook";
const hook = hookCommand("codex", "pre-bash");
const result = spawnSync(hook.command, {
  shell: true, encoding: "utf8",
  input: JSON.stringify({cwd:process.cwd(),tool_name:"Bash",tool_input:{command:"git commit --no-verify"}}),
});
if (result.status !== 0 || JSON.parse(result.stdout).hookSpecificOutput.permissionDecision !== "deny")
  throw new Error("Expected the installed hook to block bypass");
JS
for mode in false true; do
  export HARNESS_USE_VERIFY="$mode"
  bash -eo pipefail ../gate.sh
  echo 'export const value = localStorage.getItem("k");' >> index.ts
  if bash -eo pipefail ../gate.sh > ../negative.log 2>&1; then
    echo "Gate accepted the storage violation"
    exit 1
  fi
  grep -qF 'no-raw-storage' ../negative.log
  git restore index.ts
done
