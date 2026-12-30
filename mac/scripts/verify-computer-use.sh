#!/bin/bash
# The computer use bridge's checks. See docs/guide/mac-computer-use.md.
#   build    the universal app builds, and a copy without a Developer ID signature is refused as one
#   tests    the relay's peer checks and the bridge's tests that need no signature
#   signed   every signed check, on an app already signed at mac/build/verification/Toolroll.app
#   release  builds that app here, signs it with TOOLROLL_SIGN_IDENTITY, then runs every signed check
set -euo pipefail
cd "$(dirname "$0")/../.."
app=mac/build/verification/Toolroll.app
replacement=mac/build/verification/Replacement.app
suites='ComputerUse(Bridge|Session|Picker|SignInPause|HumanInput|Stop)Tests'

assemble() { bash mac/build-app.sh --universal --prepare-computer-use-verification; }

relay() {
  (cd tui && cargo build --locked -p toolroll-engine && cargo test --locked -p toolroll-engine peer_verify)
}

unsigned_build() {
  assemble
  codesign --force --deep --options runtime --entitlements mac/entitlements.plist --sign - "$app"
  codesign --verify --deep --strict "$app"
  local id
  id="$(plutil -extract CFBundleIdentifier raw "$app/Contents/Info.plist")"
  [[ "$id" == com.toolroll.mac ]] || { echo "Unexpected bundle identifier: $id" >&2; exit 1; }
  local rule='anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists'
  # codesign exits 3 only when the signature is valid and the rule refuses it, so a broken rule can't pass for a refusal.
  local refused=0
  codesign --verify --strict -R="$rule" "$app" 2>/dev/null || refused=$?
  [[ "$refused" == 3 ]] || { echo "Expected the Developer ID rule to refuse an unsigned copy (codesign exit $refused)." >&2; exit 1; }
  echo "The universal app builds, and its unsigned copy is refused."
}

run_suites() {
  local results
  results="$(mktemp -d)"
  (cd mac && swift test --force-resolved-versions --xunit-output "$results/cu-tests.xml" --filter "$suites")
  python3 -I - "$results" "$1" <<'PY'
from pathlib import Path
import sys
import xml.etree.ElementTree as ET
signed = {"requireSignedPeer()", "rejectReplacement()", "loseConsole()", "switchUsers()",
          "replaceOwnerDuringView()", "secureFocusDuringView()", "revokePermission()", "moveMouseDuringView()"}
passed = set()
for report in Path(sys.argv[1]).glob("cu-tests*.xml"):
    for case in ET.parse(report).iter("testcase"):
        if all(case.find(tag) is None for tag in ("skipped", "failure", "error")):
            passed.add(case.get("name"))
if sys.argv[2] == "signed":
    if signed - passed:
        sys.exit("Missing signed checks: " + ", ".join(sorted(signed - passed)))
elif not passed - signed:
    sys.exit("No unsigned bridge test ran.")
PY
  rm -rf "$results"
}

signed_checks() {
  node --input-type=module <<'JS'
import { spawnSync } from "node:child_process";
import { toolrollApp } from "./dist/computer-use/events.js";
const result = spawnSync("/usr/bin/codesign", ["-dv", "--verbose=4", "mac/build/verification/Toolroll.app"], { encoding: "utf8" });
const teams = [...(result.stderr ?? "").matchAll(/^TeamIdentifier=(.*)$/gm)];
if (result.status !== 0 || teams.length !== 1 || teams[0][1] !== toolrollApp.teamId) {
  throw Error("The signed app does not match the relay team.");
}
JS
  rm -rf "$replacement"
  ditto "$app" "$replacement"
  # Without a team, the hardened copy can't load its own Sparkle framework and would exit before the relay sees it.
  local entitlements=mac/build/verification/replacement.entitlements
  plutil -create xml1 "$entitlements"
  plutil -insert 'com\.apple\.security\.cs\.disable-library-validation' -bool true "$entitlements"
  codesign --force --deep --options runtime --entitlements "$entitlements" --sign - "$replacement" >/dev/null 2>&1
  codesign --verify --deep --strict "$replacement" >/dev/null 2>&1
  TOOLROLL_TEST_NODE="$(command -v node)"
  export TOOLROLL_TEST_NODE TOOLROLL_SIGNED_MAC_TESTS=1
  run_suites signed
}

case "${1:-}" in
  build) unsigned_build ;;
  tests)
    relay
    run_suites unsigned
    ;;
  signed) signed_checks ;;
  release)
    if [[ "${TOOLROLL_SIGN_IDENTITY:-}" != "Developer ID Application: "* ]]; then
      echo "Set TOOLROLL_SIGN_IDENTITY to your Developer ID Application certificate." >&2
      exit 1
    fi
    identity="$TOOLROLL_SIGN_IDENTITY"
    unset TOOLROLL_SIGN_IDENTITY
    assemble
    codesign --force --deep --options runtime --timestamp --entitlements mac/entitlements.plist --sign "$identity" "$app"
    codesign --verify --deep --strict "$app"
    relay
    npm ci --ignore-scripts
    npm run build:dist
    signed_checks
    ;;
  *)
    echo "Usage: $0 build|tests|signed|release" >&2
    exit 2
    ;;
esac
