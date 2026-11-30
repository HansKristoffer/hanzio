#!/usr/bin/env bash
# Usage: scripts/parallel.sh 'bun test' 'node scripts/verify-exports.mjs'
# CI runs its independent checks at the same time with this. Each command's output prints as
# one block once all have finished, so logs never interleave, and the run fails if any failed.
# No log groups: bun test opens its own on GitHub Actions, and groups cannot nest.
set -u
logs=$(mktemp -d)
trap 'rm -rf "$logs"' EXIT
pids=()
for i in $(seq 1 $#); do
	bash -c "${!i}" >"$logs/$i" 2>&1 &
	pids+=($!)
done
failed=0
for i in $(seq 1 $#); do
	if wait "${pids[i - 1]}"; then
		echo "=== passed: ${!i}"
		cat "$logs/$i"
	else
		failed=1
		echo "=== failed: ${!i}"
		cat "$logs/$i"
		echo "::error::Failed: ${!i}"
	fi
done
exit $failed
