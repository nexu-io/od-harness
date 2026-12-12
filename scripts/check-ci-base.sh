#!/usr/bin/env bash
# This repository requires an actual comparison even if the reusable gate falls back to HEAD.
set -euo pipefail
case "$GITHUB_EVENT_NAME" in
  pull_request) field=.pull_request.base.sha ;;
  merge_group) field=.merge_group.base_sha ;;
  push) field=.before ;;
  *) exit 1 ;;
esac
base=$(jq -er "$field | select(type == \"string\")" "$GITHUB_EVENT_PATH")
if ! [[ "$base" =~ ^[0-9a-f]{40}$ && "$base" != "$GITHUB_SHA" && "$base" == "$HARNESS_BASE_REF" ]] ||
   [[ $(git rev-parse --is-shallow-repository) != false ]] ||
   [[ $(git rev-parse HEAD) != "$GITHUB_SHA" ]] ||
   ! git merge-base --is-ancestor "$base" HEAD; then
  echo "::error::Expected full history and a distinct reachable event base matching the gate."
  exit 1
fi
