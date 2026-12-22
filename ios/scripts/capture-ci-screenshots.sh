#!/bin/bash
# Captures deterministic PNG screenshots of key ToolrollCompanion views on an iOS Simulator
# using only built-in Xcode / xcrun simctl tooling (no third-party UI drivers required).
#
# Usage: ios/scripts/capture-ci-screenshots.sh <path-to-ToolrollCompanion.app> <output-dir>
set -euo pipefail

app_path="${1:?usage: capture-ci-screenshots.sh <ToolrollCompanion.app> <output-dir>}"
out_dir="${2:?usage: capture-ci-screenshots.sh <ToolrollCompanion.app> <output-dir>}"
bundle_id="dev.toolroll.ios"

if [ ! -d "$app_path" ]; then
  echo "error: app bundle not found at $app_path" >&2
  exit 1
fi

mkdir -p "$out_dir"

# Pick the newest available iOS Simulator runtime and a preferred iPhone device type.
sim_info="$(python3 - <<'PY'
import json, subprocess, sys

runtimes_raw = json.loads(subprocess.check_output(["xcrun", "simctl", "list", "runtimes", "-j"], text=True))
ios_runtimes = [r for r in runtimes_raw.get("runtimes", []) if r.get("isAvailable") and r.get("platform") == "iOS"]
if not ios_runtimes:
    sys.exit("error: no available iOS Simulator runtime found")

def ver_key(r):
    return tuple(int(p) if p.isdigit() else 0 for p in str(r.get("version", "0")).split("."))

ios_runtimes.sort(key=ver_key, reverse=True)
runtime = ios_runtimes[0]["identifier"]

devtypes_raw = json.loads(subprocess.check_output(["xcrun", "simctl", "list", "devicetypes", "-j"], text=True))
iphones = [d for d in devtypes_raw.get("devicetypes", []) if d.get("productFamily") == "iPhone" or "iPhone" in d.get("name", "")]
if not iphones:
    sys.exit("error: no iPhone Simulator device type found")

preferred = ["iPhone 17 Pro", "iPhone 16 Pro", "iPhone 16", "iPhone 15 Pro", "iPhone 15"]
chosen = None
for want in preferred:
    for d in iphones:
        if d.get("name") == want:
            chosen = d["identifier"]
            break
    if chosen:
        break
if not chosen:
    chosen = iphones[-1]["identifier"]

print(f"{chosen}\t{runtime}")
PY
)"

device_type="$(printf '%s' "$sim_info" | cut -f1)"
runtime_id="$(printf '%s' "$sim_info" | cut -f2)"
sim_name="toolroll-ci-screens-$$"

echo "Creating Simulator ($sim_name) with device=$device_type runtime=$runtime_id"
udid="$(xcrun simctl create "$sim_name" "$device_type" "$runtime_id")"

cleanup() {
  xcrun simctl terminate "$udid" "$bundle_id" >/dev/null 2>&1 || true # guard: allow best-effort simulator teardown
  xcrun simctl shutdown "$udid" >/dev/null 2>&1 || true # guard: allow best-effort simulator teardown
  xcrun simctl delete "$udid" >/dev/null 2>&1 || true # guard: allow best-effort simulator teardown
}
trap cleanup EXIT

xcrun simctl boot "$udid"
xcrun simctl bootstatus "$udid" -b
xcrun simctl status_bar "$udid" override   --time "9:41"   --batteryState charged   --batteryLevel 100   --wifiBars 3 >/dev/null 2>&1 || true # guard: allow cosmetic status bar override

xcrun simctl install "$udid" "$app_path"

# Screen definitions: "<id>|<optional --screen value>"
screens=(
  "work-needs|"
  "work-all|all"
  "task-plan|task:t-auth-refresh"
  "task-review|task:t-frame-limits"
  "terminal-watch|terminal:watch"
  "settings|settings"
)

first=1
for mode in light dark; do
  xcrun simctl ui "$udid" appearance "$mode"
  for entry in "${screens[@]}"; do
    screen_id="${entry%%|*}"
    screen_arg="${entry#*|}"
    xcrun simctl terminate "$udid" "$bundle_id" >/dev/null 2>&1 || true # guard: allow app may not be running yet
    if [ -n "$screen_arg" ]; then
      xcrun simctl launch "$udid" "$bundle_id" --demo --screen "$screen_arg" >/dev/null
    else
      xcrun simctl launch "$udid" "$bundle_id" --demo >/dev/null
    fi
    if [ "$first" = 1 ]; then
      sleep 7
      first=0
    else
      sleep 4
    fi
    out_file="$out_dir/${screen_id}-${mode}.png"
    xcrun simctl io "$udid" screenshot --type=png "$out_file" >/dev/null
    if [ ! -s "$out_file" ]; then
      echo "error: empty screenshot at $out_file" >&2
      exit 1
    fi
    echo "Captured ${screen_id}-${mode}.png"
  done
done

# Verify every expected screenshot is a valid non-empty PNG.
python3 - "$out_dir" <<'PY'
from pathlib import Path
import sys

out_dir = Path(sys.argv[1])
pngs = sorted(out_dir.glob("*.png"))
if len(pngs) < 12:
    sys.exit(f"error: expected at least 12 PNGs, found {len(pngs)}")
for p in pngs:
    data = p.read_bytes()
    if len(data) < 1024 or not data.startswith(b"\x89PNG\r\n\x1a\n"):
        sys.exit(f"error: invalid PNG {p} ({len(data)} bytes)")
print(f"Verified {len(pngs)} valid iOS PNG screenshots in {out_dir}")
PY
