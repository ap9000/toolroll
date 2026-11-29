#!/bin/bash
# Runs the app's UI journeys (ios/ToolrollCompanionUITests) end to end in the Simulator against two seeded Macs.
#
# Starts two Macs from scripts/companion-e2e-mac.ts (ordinary, non-demo workspaces in their own folders, with their own
# HOME, console port and phone port; no model, agent or network beyond loopback), wipes the app and its keychain on
# the chosen Simulator so pairing starts clean, runs the journeys with xcodebuild, then stops exactly the Macs it
# started (by the pids it recorded). The app uses its DEBUG-only software passkey (`--soft-passkey`): the Simulator has
# no passkey sheet for toolroll.dev, so only the authenticator is simulated; the Macs verify every registration and
# assertion with their real checks.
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
pids=()
stop_macs() {
  # Each Mac's npx, then that process's own children (tsx, node, dns-sd), each by exact pid.
  local all=() kid
  descend() { for kid in $(pgrep -P "$1" || true); do all+=("$kid"); descend "$kid"; done; }
  for pid in "${pids[@]:-}"; do [ -n "$pid" ] && { all+=("$pid"); descend "$pid"; }; done
  for pid in "${all[@]:-}"; do [ -n "$pid" ] && kill "$pid" 2>/dev/null || true; done
}
trap stop_macs EXIT

start_mac() { # <letter> <console port> <phone port>
  local dir="$out/mac$1"
  rm -rf "$dir"; mkdir -p "$dir/.config"
  (cd "$here" && HOME="$dir" XDG_CONFIG_HOME="$dir/.config" TOOLROLL_PHONE_PORT="$3" TOOLROLL_RELAY_URL=off \
    npx tsx scripts/companion-e2e-mac.ts --dir "$dir" --port "$2" --label "Studio $1" > "$out/mac$1.log" 2>&1) &
  pids+=("$!")
}
start_mac A 4451 4251
start_mac B 4452 4252
for _ in $(seq 1 60); do [ -f "$out/macA/mac.json" ] && [ -f "$out/macB/mac.json" ] && break; sleep 1; done
[ -f "$out/macA/mac.json" ] && [ -f "$out/macB/mac.json" ] || { echo "the Macs didn't start: see $out/mac*.log" >&2; exit 1; }
macs="{\"a\":$(cat "$out/macA/mac.json"),\"b\":$(cat "$out/macB/mac.json")}"

xcrun simctl boot "$udid" 2>/dev/null || true
xcrun simctl uninstall "$udid" dev.toolroll.ios 2>/dev/null || true
xcrun simctl keychain "$udid" reset

cd "$here/ios"
TEST_RUNNER_E2E_MACS="$macs" TEST_RUNNER_E2E_OUT="$out/shots" xcodebuild -project ToolrollCompanion.xcodeproj \
  -scheme ToolrollCompanion -destination "platform=iOS Simulator,id=$udid" -resultBundlePath "$out/journeys.xcresult" \
  test -only-testing:"$filter" > "$out/xcodebuild.log" 2>&1 && status=0 || status=$?
grep -E "Test Case .*(passed|failed)|error:" "$out/xcodebuild.log" || true
echo "screenshots and trees: $out/shots   log: $out/xcodebuild.log"
exit "$status"
