#!/bin/bash
# Runs the app's UI journeys (ios/ToolrollCompanionUITests) end to end in the Simulator against seeded Macs, in parallel.
#
# The app is built for testing once. The journeys are then split into shards that run at the same time, each on its own
# clone of the given Simulator and against its own pair of seeded Macs (scripts/companion-e2e-macs.mjs → each a non-demo
# workspace from companion-e2e-mac.mts in a throwaway world of its own: a fresh temp root, HOME, XDG folders and an
# allowlisted PATH, never the person's home, provider config or agent CLIs). Every shard starts with the pairing journey
# (test00), so no shard depends on another's state. The app uses its DEBUG, Simulator-only software passkey
# (`--soft-passkey`): only the authenticator is simulated; the Macs verify every registration and assertion for real.
# Clones made here are deleted at the end, and every Mac launcher started here is stopped.
#
# Usage: ios/scripts/run-ui-journeys.sh <simulator udid> [filter …] [--smoke] [--shards N] [--out DIR]
#   no filter     the full iPhone suite, sharded (default 2 shards: each is a Simulator and two seeded Macs)
#   --smoke       the quick set: pairing, steer and stop, approve a card, decide a workflow and resume, each with the passkey;
#                 the swipe deck (test18) rejoins once its open deck-close bug is fixed
#   filter …      xcodebuild -only-testing filters, run together in one shard (the pairing journey is added for
#                 CompanionJourneyUITests tests); e.g. ToolrollCompanionUITests/IPadJourneyUITests on an iPad Simulator
#   --out         where screenshots, accessibility trees, logs and result bundles go (default: a new temporary folder)
set -euo pipefail
here="$(cd "$(dirname "$0")/../.." && pwd)"
udid="${1:?usage: run-ui-journeys.sh <simulator udid> [filter …] [--smoke] [--shards N] [--out DIR]}"
shift
out=""; smoke=0; shards=2; filters=()
while [ $# -gt 0 ]; do
  case "$1" in
    --out) out="${2:?}"; shift 2 ;;
    --smoke) smoke=1; shift ;;
    --shards) shards="${2:?}"; shift 2 ;;
    *) filters+=("$1"); shift ;;
  esac
done
[ -n "$out" ] || out="$(mktemp -d -t toolroll-ui-journeys)"
mkdir -p "$out"
started=$(date +%s)

class="ToolrollCompanionUITests/CompanionJourneyUITests"
pair="$class/test00PairingAndApprovalsPolicy"
plan=()
if [ ${#filters[@]} -gt 0 ]; then
  line=""
  for one in "${filters[@]}"; do
    case "$one" in "$class"/*) [[ " $line " == *" $pair "* ]] || line="$pair $line" ;; esac
    line="$line $one"
  done
  plan+=("$line")
elif [ "$smoke" = 1 ]; then
  plan+=("$pair $class/test07SteerAndStop $class/test09ApproveCardWithPasskey $class/test09bWorkflowDecisionWithPasskey $class/test10ResumeCardWithPasskey")
else
  # Each shard keeps the suite's own order (a journey may rely on what an earlier one in its shard did).
  all=(
    "test01bOpenAndReadWithoutAPrompt test02ReversibleAnswer test03IrreversibleRefusedThenAllowed test04ReleaseHold test05RetryWithDigestPin test06PlanAgain test11fCancelLeadModelChange test11fLandCheckedOutResult test11gStartWorkflowInThreeTaps test11gSendingTwiceStartsOneTask test11iEditWorkflowSteps test11jSayAWorkflowStep"
    "test07SteerAndStop test08LeadCardsConfirmDismissStop test09ApproveCardWithPasskey test09bWorkflowDecisionWithPasskey test10ResumeCardWithPasskey test11MessageFromThePhoneGetsACard test11cSlowReplyUpdatesWithoutLeavingTheScreen test11bNewConversationKeepsTheEarlierOne test11dDirectChat test11eDirectChatScrollsAtTheLargestText test12dASessionStillAsksForSecretsAndReleases testDirectSecretCard testDirectSecretEntry testOnePasswordItem"
    "test12ApprovalsPolicyTightenFreelyLoosenWithPasskey test12bProjectLeadAndReset test12eLinkLeavesTheLeadSettings test12cWhatsNewFromSettings test11lWorkflowIntent test11mWorkflowIntentAtALargeSize test11nAskForAWorkflowChange test17bBeforeAndAfter test17cPicturesThatDoNotLoad test17ResultEvidenceAndDraftSurvivesRestart test18SwipeToDecideJourney test19RoadmapTabBoardQuickAddPromoteAndDraft test21ApproveTheFirstItemAndTheNextOneLeads"
    "test01aThreadAlertsAcrossDevices test13PairASecondMac test14SwitchMidActionNothingCrosses test15SiriDraftGoesToTheChosenMac test15bSiriOverflowKeepsItsMac test16RemoveOneMac test21bArchiveLinkedTasksTogether"
  )
  # Fewer shards than groups: groups share a shard, in order.
  for ((i = 0; i < shards && i < ${#all[@]}; i++)); do plan+=(""); done
  for ((g = 0; g < ${#all[@]}; g++)); do
    s=$((g % ${#plan[@]}))
    for t in ${all[$g]}; do plan[$s]="${plan[$s]} $class/$t"; done
  done
  for ((s = 0; s < ${#plan[@]}; s++)); do plan[$s]="$pair${plan[$s]}"; done
  plan[0]="${plan[0]} ToolrollCompanionUITests/LeadTranscriptJourneyUITests/testLiveShelf"
fi

pids=(); clones=()
stop_all() {
  for pid in "${pids[@]:-}"; do [ -n "$pid" ] && kill "$pid" 2>/dev/null || true; done # guard: allow a launcher that already exited
  for pid in "${pids[@]:-}"; do [ -n "$pid" ] && wait "$pid" 2>/dev/null || true; done # guard: allow a launcher that already exited
  for clone in "${clones[@]:-}"; do
    [ -n "$clone" ] || continue
    xcrun simctl shutdown "$clone" 2>/dev/null || true # guard: allow a clone that never booted
    xcrun simctl delete "$clone" 2>/dev/null || true # guard: allow a clone already gone
  done
}
trap stop_all EXIT

# The seeded Macs render their console pages from the web bundle (dist/): a fresh checkout has none, and every page then
# arrives empty (no pairing code, no CSRF), so build it first.
if [ ! -f "$here/dist/browser/manifest.json" ]; then
  (cd "$here" && node scripts/build-dist.mjs && node scripts/postbuild.mjs) > "$out/dist.log" 2>&1 || { echo "web build failed: see $out/dist.log" >&2; exit 1; }
fi

# One build for every shard.
dd="$out/derived"
cd "$here/ios"
xcrun simctl shutdown "$udid" 2>/dev/null || true # guard: allow an already-shut-down simulator (clones need it down)
xcodebuild -project ToolrollCompanion.xcodeproj -scheme ToolrollCompanion -destination "platform=iOS Simulator,id=$udid" \
  -derivedDataPath "$dd" build-for-testing > "$out/build.log" 2>&1 || { echo "build failed: see $out/build.log" >&2; exit 1; }
built=$(date +%s)

# Each shard: its own Macs (ports apart), its own Simulator (a clone), its own run.
runs=()
for ((s = 0; s < ${#plan[@]}; s++)); do
  dir="$out/shard$s"; mkdir -p "$dir"
  a=$((4461 + 10 * s)); b=$((a + 1))
  (cd "$here" && exec node scripts/companion-e2e-macs.mjs --out "$dir" --macs "A:$a:$((a + 200)),B:$b:$((b + 200))" > "$dir/macs.log" 2>&1) &
  pids+=($!)
  if [ ${#plan[@]} -eq 1 ]; then sim="$udid"; else
    sim="$(xcrun simctl clone "$udid" "toolroll-journeys-$$-$s")"; clones+=("$sim")
  fi
  echo "$sim" > "$dir/simulator"
done
for ((s = 0; s < ${#plan[@]}; s++)); do
  dir="$out/shard$s"; sim="$(cat "$dir/simulator")"
  for _ in $(seq 1 120); do [ -f "$dir/macs.json" ] && break; sleep 1; done
  [ -f "$dir/macs.json" ] || { echo "shard $s: the Macs didn't start: see $dir/macs.log" >&2; exit 1; }
  xcrun simctl boot "$sim" 2>/dev/null || true # guard: allow an already-booted simulator refuses to boot again
  xcrun simctl uninstall "$sim" dev.toolroll.ios 2>/dev/null || true # guard: allow a fresh simulator has no app to remove
  xcrun simctl keychain "$sim" reset
  only=(); for t in ${plan[$s]}; do only+=("-only-testing:$t"); done
  (TEST_RUNNER_E2E_MACS="$(cat "$dir/macs.json")" TEST_RUNNER_E2E_OUT="$dir/shots" xcodebuild -project ToolrollCompanion.xcodeproj \
    -scheme ToolrollCompanion -destination "platform=iOS Simulator,id=$sim" -derivedDataPath "$dd" \
    -resultBundlePath "$dir/journeys.xcresult" test-without-building "${only[@]}" > "$dir/xcodebuild.log" 2>&1; echo $? > "$dir/status") &
  runs+=($!)
done
for run in "${runs[@]}"; do wait "$run" || true; done # guard: allow each shard's status is read from its file below

status=0; passed=0; failed=0
for ((s = 0; s < ${#plan[@]}; s++)); do
  dir="$out/shard$s"
  [ "$(cat "$dir/status" 2>/dev/null || echo 1)" = 0 ] || status=1
  p=$(grep -cE "Test Case .* passed" "$dir/xcodebuild.log" || true) # guard: allow a shard with no passes
  f=$(grep -cE "Test Case .* failed" "$dir/xcodebuild.log" || true) # guard: allow a shard with no failures
  passed=$((passed + p)); failed=$((failed + f))
  grep -E "Test Case .* failed|error: -\[" "$dir/xcodebuild.log" | sed "s/^/shard $s: /" || true # guard: allow a shard with nothing to report
done
rm -rf "$dd"
ended=$(date +%s)
echo "passed $passed, failed $failed · build $((built - started)) s, journeys $((ended - built)) s, total $((ended - started)) s · ${#plan[@]} shard(s)"
echo "screenshots, trees and logs: $out/shard*/"
exit "$status"
