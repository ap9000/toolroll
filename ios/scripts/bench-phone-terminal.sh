#!/bin/bash
# Repeatable iOS Simulator performance benchmark for the interactive iPhone terminal.
# Measures on Simulator (not physical device) against a disposable fixture Mac:
#   - key -> echo latency p50/p95/p99 over >= 200 independent keys
#   - attach -> first frame latency (cold + 20 warm cycles)
#   - phys_footprint memory delta and view deallocation across 20 open/close cycles
#
# Usage: bash ios/scripts/bench-phone-terminal.sh <simulator udid> [--out DIR]
set -euo pipefail
here="$(cd "$(dirname "$0")/../.." && pwd)"
udid="${1:?usage: bench-phone-terminal.sh <simulator udid> [--out DIR]}"
shift
out="$here/evidence/terminal-bench"
while [ $# -gt 0 ]; do
  case "$1" in
    --out) out="${2:?}"; shift 2 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

rm -rf "$out/shard0"

bash "$here/ios/scripts/run-ui-journeys.sh" "$udid" \
  --internal-phone-terminals \
  ToolrollCompanionUITests/PhoneTerminalBenchUITests \
  --out "$out"

result="$out/shard0/shots/bench-results.json"
if [ -f "$result" ]; then
  echo ""
  echo "=== Interactive iPhone Terminal Simulator Benchmark ==="
  cat "$result"
else
  echo "benchmark result JSON not found at $result" >&2
  exit 1
fi
