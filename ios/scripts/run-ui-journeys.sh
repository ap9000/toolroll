#!/bin/bash
# Runs the app's UI journeys (ios/ToolrollCompanionUITests) end to end in the Simulator against two seeded Macs.
#
# Starts two Macs through scripts/companion-e2e-macs.mjs: each a seeded, non-demo workspace (companion-e2e-mac.mts) in a
# throwaway world of its own (isolated-env.mjs: a fresh temp root, HOME, XDG folders and an allowlisted PATH, never the
# person's home, provider config or agent CLIs; checkedEnv before the spawn). Then it wipes the app and its keychain on
# the chosen Simulator so pairing starts clean, runs the journeys with xcodebuild, and stops the launcher, which stops
# exactly the Macs it started and removes their root. The app uses its DEBUG, Simulator-only software passkey
# (`--soft-passkey`): the Simulator has no passkey sheet for toolroll.dev, so only the authenticator is simulated; the
# Macs verify every registration and assertion with their real checks.
#
# Usage: ios/scripts/run-ui-journeys.sh <simulator udid> [<xcodebuild -only-testing filter>] [--out DIR]
#   iPhone: the default filter. iPad: an iPad Simulator with ToolrollCompanionUITests/IPadJourneyUITests.
#   default filter: ToolrollCompanionUITests/CompanionJourneyUITests
#   --out: where screenshots, accessibility trees, logs and the result bundle go (default: a new temporary folder)
set -euo pipefail
here="$(cd "$(dirname "$0")/../.." && pwd)"
udid="${1:?usage: run-ui-journeys.sh <simulator udid> [filter] [--out DIR]}"
shift
filter="ToolrollCompanionUITests/CompanionJourneyUITests"
out=""
while [ $# -gt 0 ]; do
  case "$1" in
    --out) out="${2:?}"; shift 2 ;;
    *) filter="$1"; shift ;;
  esac
done
[ -n "$out" ] || out="$(mktemp -d -t toolroll-ui-journeys)"
mkdir -p "$out"
launcher=""
stop_macs() { [ -n "$launcher" ] && kill "$launcher" 2>/dev/null && wait "$launcher" 2>/dev/null || true; } # guard: allow the Macs may already have exited
trap stop_macs EXIT

(cd "$here" && exec node scripts/companion-e2e-macs.mjs --out "$out" > "$out/macs.log" 2>&1) &
launcher=$!
for _ in $(seq 1 120); do [ -f "$out/macs.json" ] && break; kill -0 "$launcher" 2>/dev/null || break; sleep 1; done
[ -f "$out/macs.json" ] || { echo "the Macs didn't start: see $out/macs.log and $out/mac*.log" >&2; exit 1; }
macs="$(cat "$out/macs.json")"

xcrun simctl boot "$udid" 2>/dev/null || true # guard: allow an already-booted simulator refuses to boot again
xcrun simctl uninstall "$udid" dev.toolroll.ios 2>/dev/null || true # guard: allow a fresh simulator has no app to remove
xcrun simctl keychain "$udid" reset

cd "$here/ios"
TEST_RUNNER_E2E_MACS="$macs" TEST_RUNNER_E2E_OUT="$out/shots" xcodebuild -project ToolrollCompanion.xcodeproj \
  -scheme ToolrollCompanion -destination "platform=iOS Simulator,id=$udid" -resultBundlePath "$out/journeys.xcresult" \
  test -only-testing:"$filter" > "$out/xcodebuild.log" 2>&1 && status=0 || status=$?
grep -E "Test Case .*(passed|failed)|error:" "$out/xcodebuild.log" || true # guard: allow a summary with no matching lines is not a failure; xcodebuild's status is
echo "screenshots and trees: $out/shots   log: $out/xcodebuild.log"
exit "$status"
